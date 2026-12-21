#!/usr/bin/env python3
import argparse
import getpass
import hashlib
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
from sdk import socket_to, read, write, result


def call(path, request):
    with socket_to(str(path)) as (sock, reader):
        write(sock, request)
        return read(reader)


def main():
    parser = argparse.ArgumentParser()
    run = os.environ.get("CURATORIUM_RUN") or str(Path(os.environ.get("XDG_RUNTIME_DIR", "/tmp")) / "curatorium")
    parser.add_argument("--run", default=run, type=Path)
    sub = parser.add_subparsers(dest="command", required=True)
    for op in ["status", "proposals", "credential-status", "credential-delete", "credential-check"]:
        sub.add_parser(op)
    p = sub.add_parser("audit")
    p.add_argument("--before", type=int)
    p.add_argument("--limit", type=int)
    for op in ["proposal", "review", "approve", "reject"]:
        p = sub.add_parser(op)
        p.add_argument("id")
        p.add_argument("--commit")
    for op in ("definition", "task-history"):
        p = sub.add_parser(op)
        p.add_argument("name")
    for op in ("task-revision", "rollback-task"):
        p = sub.add_parser(op)
        p.add_argument("name")
        p.add_argument("revision", type=int)
    p = sub.add_parser("propose")
    p.add_argument("file", type=Path)
    p.add_argument("--thread")
    p = sub.add_parser("credential-set")
    p.add_argument("--endpoint", required=True)
    p.add_argument("--model", required=True)
    p = sub.add_parser("chat")
    p.add_argument("text")
    args = parser.parse_args()
    admin = args.run / "admin/admin.sock"
    op = args.command
    session = getpass.getpass("Session token: ")
    sudo = getpass.getpass("Sudo JWT (for administration): ") if op != "chat" else None

    def authorized(path, data):
        return call(path, {**data, "session": session, "sudo": sudo})

    if op == "chat":
        response = authorized(args.run / "user/user.sock", {"op": "chat", "text": args.text})
    elif op == "credential-set":
        token = getpass.getpass("Provider token: ")
        response = authorized(admin, {"op": "credential_set", "endpoint": args.endpoint, "model": args.model, "token": token})
    elif op == "propose":
        changes = json.loads(args.file.read_text())
        response = authorized(admin, {"op": "propose", "changes": changes if isinstance(changes, list) else [changes], "thread": args.thread})
    elif op == "rollback-task":
        preview = result(authorized(admin, {"op": "task_revision", "name": args.name, "revision": args.revision}))
        print(json.dumps(preview, ensure_ascii=False, indent=2))
        if input("Type the task name and revision to confirm (name epoch): ").strip() != f"{args.name} {args.revision}":
            raise SystemExit("cancelled")
        response = authorized(admin, {"op": "rollback_task", "name": args.name, "revision": args.revision,
                                      "expected_epoch": preview["current_epoch"]})
    elif op in ("approve", "reject"):
        proposal = result(authorized(admin, {"op": "proposal", "id": args.id, "commit": args.commit}))
        if not proposal or proposal["status"] != "pending":
            raise SystemExit("proposal is not pending")
        print(json.dumps(proposal, ensure_ascii=False, indent=2))
        if input("Type the proposal ID to confirm " + op + ": ").strip() != args.id:
            raise SystemExit("cancelled")
        review = proposal["review"]
        digest = hashlib.sha256(review.encode()).hexdigest() if isinstance(review, str) else None
        response = authorized(admin, {"op": "decide", "id": args.id, "commit": proposal["commit"], "approve": op == "approve", "review_digest": digest, "expected_epoch": proposal["epoch"]})
    else:
        request = {"op": op.replace("-", "_")}
        if op == "audit":
            request.update(before=args.before, limit=args.limit)
        if hasattr(args, "id"):
            request["id"] = args.id
            request["commit"] = args.commit
        if hasattr(args, "name"):
            request["name"] = args.name
        if hasattr(args, "revision"):
            request["revision"] = args.revision
        response = authorized(admin, request)
    print(json.dumps(response, ensure_ascii=False, indent=2))
    return 1 if "error" in response else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, ValueError, OSError) as exc:
        print("Request failed: " + str(exc), file=sys.stderr)
        sys.exit(1)

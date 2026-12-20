#!/usr/bin/env python3
"""Package text source and a security model as a definition proposal."""
import argparse
import json
import re
import subprocess
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--name", required=True)
    parser.add_argument("--kind", choices=("task", "service"), required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--code", required=True, type=Path)
    parser.add_argument("--security", required=True, type=Path)
    parser.add_argument("--network", action="store_true")
    parser.add_argument("--protocol", type=Path, help="service request/response contract")
    parser.add_argument("--shared", action="store_true")
    parser.add_argument("--workspace", action="store_true", help="shared /shared workspace for dialogue or shell")
    parser.add_argument("--endpoint", choices=("admin", "user", "auth"))
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("command", nargs="+")
    args = parser.parse_args()
    image = subprocess.check_output(["podman", "image", "inspect", "--format", "{{.Id}}", args.image], text=True).strip()
    if not image.startswith("sha256:"):
        image = "sha256:" + image
    files = {}
    for path in sorted(args.code.iterdir()):
        if not path.is_file() or path.is_symlink() or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]*", path.name):
            raise SystemExit("code directory must contain only regular text files with simple names")
        files[path.name] = path.read_text()
    manifest = {"name": args.name, "kind": args.kind, "image": image, "command": args.command,
                "files": files, "security": args.security.read_text(), "network": args.network,
                "shared": args.shared, "endpoint": args.endpoint}
    if args.workspace:
        if args.name not in ("dialogue", "shell"):
            parser.error("--workspace requires dialogue or shell")
        manifest["workspace"] = True
    if args.protocol:
        if args.kind != "service":
            parser.error("--protocol requires --kind service")
        manifest["protocol"] = args.protocol.read_text()
    with args.output.open("x") as file:
        json.dump({"action": "define", "manifest": manifest}, file, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()

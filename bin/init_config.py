#!/usr/bin/env python3
import argparse
import json
import os
import re
import subprocess
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--image", help="locally installed, administrator-reviewed Python runtime image")
    mode.add_argument("--distribution", action="store_true", help="generate declarative configuration without a local runtime binding")
    parser.add_argument("--origin", default="https://localhost:8443", help="exact external HTTPS application origin")
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    origin = urlsplit(args.origin)
    if origin.scheme != "https" or not origin.hostname or origin.username or origin.password or origin.path or origin.query or origin.fragment:
        raise SystemExit("origin must be an exact HTTPS origin without a path")
    manifests = []
    for name, kind, script, files, network, endpoint in [
        ("root", "task", "root.py", ["sdk.py"], False, "admin"),
        ("dialogue", "task", "dialogue.py", ["sdk.py"], False, "user"),
        ("agent-manager", "service", "agent_manager.py", ["sdk.py", "workspace.py", "conversation.py"], False, None),
        ("agent", "service", "agent.py", ["sdk.py", "dialogue_tools.py", "agent_tools.py", "workspace.py", "conversation.py", "widget_spec.md"], False, None),
        ("decider", "task", "decider.py", ["sdk.py"], False, None),
        ("http", "service", "http_proxy.py", ["sdk.py", "network.py"], True, None),
        ("llm", "service", "llm.py", ["sdk.py", "network.py", "providers.py", "model_capabilities.py", "model_capabilities.jsonl"], True, None),
        ("model-catalog", "service", "model_catalog.py", ["sdk.py"], False, None),
        ("auth", "service", "auth.py", ["sdk.py"], False, "auth"),
        ("shell", "service", "shell.py", ["sdk.py"], False, None),
        ("secrets", "service", "secrets_service.py", ["sdk.py"], False, None),
        ("git-fetch", "service", "git_fetch.py", ["sdk.py"], False, None),
        ("integrator", "task", "integrator.py", ["sdk.py"], False, None),
    ]:
        manifests.append({
            "name": name, "title": {"agent-manager":"Agent Manager","agent":"Agent","shell":"Shell","dialogue":"Dialogue","llm":"LLM"}.get(name,name), "kind": kind, "runtime": "python", "command": ["python3", "/curatorium/code/" + script],
            "files": {f: (ROOT / "initial" / f).read_text() for f in [script, *files]},
            "security": (ROOT / "initial" / (name + ".md")).read_text(),
            "network": network, "shared": False, "endpoint": endpoint,
            **({"workspace": {"default": {"project": "rw", "conversation": "rw", "attachment": "rw", "context/common": "rw"}}} if name == "agent-manager" else
               {"workspace_allocatable":{"context/common":"rw","project":"rw","conversation":"rw","attachment":"ro"}} if name in ("agent","shell") else {})
        })
    for manifest in manifests:
        if manifest["name"] in ("secrets", "llm", "agent-manager"):
            manifest["scopes"] = ["basic", "admin"]
        if manifest["name"] == "llm":
            manifest["scopes"].append("catalog")
        if manifest["name"] == "model-catalog":
            manifest["protocol"] = (
                'JSON request {"op":"models"} or {"op":"models","provider":"chatgpt"} returns '
                '{"ok":{"models":[{"provider","model","name"}],"default":{"provider","model"}|null,'
                '"errors":{"<provider>":{"error":"<code>","status":<int>,"provider_error":"<code>"}}}}. '
                'The list is the same set of resolvable routes the dialogue model picker offers, derived from the LLM '
                'service available_models operation; rows are de-duplicated and bounded. Failures return '
                '{"error":"<code>"} with codes invalid_request, unsupported_op, denied, llm_unavailable, internal_error. '
                'No other operation exists and no secrets or credentials are returned.'
            )
        if manifest["name"] in ("agent","shell"):
            manifest["instantiable"] = True
        if manifest["name"] == "http":
            manifest["protocol"] = 'JSON request {"op":"request","method":"GET","url":"https://..."}; response has status, content_type, body_base64. An access grant also installs standard http_proxy/https_proxy (HTTP/CONNECT to public ports 80/443) in the caller.'
        if manifest["name"] == "secrets":
            manifest["trace_connections"] = False
            manifest["protocol"] = 'basic: {"op":"get","name":"secret-name"} returns {"ok":"value"} if permitted by the service ACL. admin: list metadata, set, consumers, delete; no implicit retrieval. Consumers must keep values only in volatile memory, send them only to intended recipients, and never include them in persistent storage, events, dialogue, proposals or tool results.'
        if manifest["name"] == "auth":
            manifest["trace_connections"] = False
            manifest["files"]["auth_config.json"] = json.dumps({"origin": args.origin, "rp_id": origin.hostname})
    changes = [{"action": "access", "from": source, "to": target, "allow": True}
               for source, target in [("root", "llm"), ("dialogue", "llm"), ("root", "auth"), ("dialogue", "auth"), ("dialogue", "agent-manager"), ("agent-manager", "agent"), ("agent", "agent-manager"),
               ("agent-manager", "shell"), ("agent","llm"), ("root", "secrets"), ("root", "git-fetch"), ("agent", "git-fetch"), ("git-fetch", "http"),
               ("model-catalog", "llm"), ("agent", "model-catalog")]]
    for change in changes:
        if (change["from"], change["to"]) == ("root", "llm"):
            change["scope"] = ["basic", "admin"]
        elif (change["from"], change["to"]) == ("model-catalog", "llm"):
            change["scope"] = ["catalog"]
        elif (change["from"], change["to"]) in (("root", "secrets"), ("dialogue", "agent-manager")):
            change["scope"] = ["admin"]
    changes.extend([{"action":"privilege","name":"dialogue","privileges":["events:read","events:stream"]},
                    {"action":"privilege","name":"agent-manager","privileges":["inspect:design","instantiate","destroy_instance"]}])
    changes.append({"action": "privilege", "name": "agent", "privileges": ["events:read", "events:stream", "inspect:design", "discussion:read", "discussion:comment", "discussion:amend", "remote:read", "remote:propose",
                      *["propose:" + a for a in ("define", "define_subtype", "destroy_subtype", "subtype_privilege", "state", "privilege", "access", "message_access", "scheduler", "build", "instantiate", "destroy_instance", "instance_privilege", "instance_access", "instance_message_access", "hooks")]]})
    changes.extend([
        {"action": "privilege", "name": "git-fetch", "privileges": ["remote:read", "remote:import"]},
        {"action": "privilege", "name": "integrator", "privileges": ["proposal:merge"]},
        {"action": "hooks", "targets": ["integrator"]},
    ])
    changes.extend({
        "action": "define_subtype", "type": name, "name": "distribution-merge",
        "security": "Marks distribution conflict resolution and candidate submission. Adds no authority and does not receive administrator credentials.",
    } for name in ("agent", "shell"))
    changes.extend({"action":"destroy_instance","name":name} for name in ("agent","shell"))
    changes.append({"action": "scheduler", "settings": {"decider": "decider", "targets": ["dialogue"], "minutes": 5}})
    args.output.parent.mkdir(parents=True, exist_ok=True)
    if not args.distribution:
        image = subprocess.check_output(["podman", "image", "inspect", "--format", "{{.Id}}", args.image], text=True).strip()
        if not image.startswith("sha256:"):
            image = "sha256:" + image
        if not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
            raise SystemExit("image ID could not be resolved")
        runtime_path = Path(os.environ.get("CURATORIUM_RUNTIMES") or args.output.parent / "runtimes.json")
        if not runtime_path.exists():
            runtime_path.parent.mkdir(parents=True, exist_ok=True)
            with runtime_path.open("x") as file:
                json.dump({"python": image}, file, indent=2)
            runtime_path.chmod(0o600)
        elif json.loads(runtime_path.read_text()).get("python") != image:
            raise SystemExit("python runtime mapping already exists with a different image ID: update it as infrastructure maintainer")
    with args.output.open("x") as file:
        json.dump({"manifests": manifests, "changes": changes}, file, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()

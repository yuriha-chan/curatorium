#!/usr/bin/env python3
import argparse
import json
import re
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--image", required=True, help="locally installed, administrator-reviewed Python runtime image")
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    image = subprocess.check_output(["podman", "image", "inspect", "--format", "{{.Id}}", args.image], text=True).strip()
    if not image.startswith("sha256:"):
        image = "sha256:" + image
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
        raise SystemExit("image ID could not be resolved")
    manifests = []
    for name, kind, script, files, network, endpoint in [
        ("root", "task", "root.py", ["sdk.py"], False, "admin"),
        ("dialogue", "task", "dialogue.py", ["sdk.py"], False, "user"),
        ("decider", "task", "decider.py", ["sdk.py"], False, None),
        ("http", "service", "http_proxy.py", ["sdk.py", "network.py", "quota.py"], True, None),
        ("llm", "service", "llm.py", ["sdk.py", "network.py", "quota.py"], True, None),
    ]:
        manifests.append({
            "name": name, "kind": kind, "image": image, "command": ["python3", "/curatorium/code/" + script],
            "files": {f: (ROOT / "initial" / f).read_text() for f in [script, *files]},
            "security": (ROOT / "initial" / (name + ".md")).read_text(),
            "network": network, "shared": False, "endpoint": endpoint
        })
    changes = [{"action": "access", "from": source, "to": target, "allow": True}
               for source, target in [("root", "llm"), ("dialogue", "llm")]]
    changes.append({"action": "scheduler", "settings": {"decider": "decider", "targets": ["dialogue"], "minutes": 5}})
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("x") as file:
        json.dump({"manifests": manifests, "changes": changes}, file, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()

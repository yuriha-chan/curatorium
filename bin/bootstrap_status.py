#!/usr/bin/env python3
import argparse
import os
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
from sdk import socket_to, read, write

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--wait", type=int, default=120)
    args = parser.parse_args()
    run = Path(os.environ.get("CURATORIUM_RUN") or Path(os.environ["XDG_RUNTIME_DIR"]) / "curatorium")
    deadline = time.monotonic() + args.wait
    while time.monotonic() < deadline:
        try:
            with socket_to(str(run / "auth/auth.sock"), timeout=5) as (sock, reader):
                write(sock, {"op": "bootstrap"})
                reply = read(reader)["ok"]
                if reply["initialized"]:
                    print("Curatorium authentication: passkeys registered", flush=True)
                else:
                    print("Curatorium initialization password: " + reply["password"], flush=True)
                return 0
        except (OSError, ValueError, KeyError):
            time.sleep(1)
    print("Curatorium authentication service is not reachable", file=sys.stderr)
    return 1

if __name__ == "__main__":
    sys.exit(main())

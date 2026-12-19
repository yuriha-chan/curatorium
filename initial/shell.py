import os
import selectors
import signal
import subprocess
import time

from sdk import serve

OUTPUT_LIMIT = 16_000
TIME_LIMIT = 20


def execute(command, cwd):
    env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": str(cwd), "LANG": "C.UTF-8", "TMPDIR": "/tmp"}
    for key in ("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY"):
        if key in os.environ:
            env[key] = os.environ[key]
    process = subprocess.Popen(
        ["/bin/sh", "-c", command], cwd=cwd,
        env=env,
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True,
    )
    output = {"stdout": bytearray(), "stderr": bytearray()}
    deadline = time.monotonic() + TIME_LIMIT
    reason = None
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ, "stdout")
            selector.register(process.stderr, selectors.EVENT_READ, "stderr")
            while selector.get_map():
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    reason = "timeout"
                    break
                for key, _ in selector.select(remaining):
                    chunk = os.read(key.fd, 4096)
                    if not chunk:
                        selector.unregister(key.fileobj)
                        continue
                    room = OUTPUT_LIMIT - sum(map(len, output.values()))
                    output[key.data].extend(chunk[:room])
                    if len(chunk) > room:
                        reason = "output_limit"
                        break
                if reason:
                    break
        if not reason:
            try:
                process.wait(timeout=max(0, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                reason = "timeout"
    finally:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait()
        process.stdout.close()
        process.stderr.close()
    return {"exit_code": process.returncode, "stopped": reason,
            **{key: value.decode("utf-8", errors="replace") for key, value in output.items()}}


def handle(source, request):
    if source != "dialogue":
        return {"error": "denied"}
    command = request.get("command")
    if set(request) != {"op", "command"} or request["op"] != "run" or not isinstance(command, str) or not 1 <= len(command.encode()) <= 16_000 or "\x00" in command:
        return {"error": "invalid_command"}
    return {"ok": execute(command, "/data")}


if __name__ == "__main__":
    os.umask(0o077)
    serve(handle)

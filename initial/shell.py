import os
import selectors
import signal
import subprocess

from sdk import LIMIT, serve


def execute(command, cwd, client=None):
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
    reason = None
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ, "stdout")
            selector.register(process.stderr, selectors.EVENT_READ, "stderr")
            if client is not None:
                selector.register(client, selectors.EVENT_READ, "client")
            while process.poll() is None or any(key.data != "client" for key in selector.get_map().values()):
                for key, _ in selector.select(0.1):
                    if key.data == "client":
                        reason = "disconnected"
                        break
                    chunk = os.read(key.fd, 4096)
                    if not chunk:
                        selector.unregister(key.fileobj)
                        continue
                    output[key.data].extend(chunk)
                    if sum(map(len, output.values())) > LIMIT:
                        reason = "response_transport_limit"
                        break
                if reason:
                    break
    finally:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait()
        process.stdout.close()
        process.stderr.close()
    if reason == "response_transport_limit":
        return {"error": reason}
    return {"exit_code": process.returncode, "stopped": reason,
            **{key: value.decode("utf-8", errors="replace") for key, value in output.items()}}


def handle(source, request, client=None):
    if source != "dialogue":
        return {"error": "denied"}
    command = request.get("command")
    if set(request) != {"op", "command"} or request["op"] != "run" or not isinstance(command, str) or not command or "\x00" in command:
        return {"error": "invalid_command"}
    reply = execute(command, "/data", client)
    return reply if "error" in reply else {"ok": reply}


if __name__ == "__main__":
    os.umask(0o077)
    serve(handle, pass_socket=True)

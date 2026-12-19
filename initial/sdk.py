import json
import os
import socket
import time
import threading
from contextlib import contextmanager

SOCKET = os.environ.get("CURATORIUM_SOCKET", "/curatorium/ipc/s")


def write(sock, value):
    payload = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
    sock.sendall(payload)


def read(reader):
    line = reader.readline()
    if not line or not line.endswith(b"\n"):
        raise ValueError("invalid message frame")
    value = json.loads(line)
    if not isinstance(value, dict):
        raise ValueError("expected JSON object")
    return value


@contextmanager
def socket_to(path=SOCKET, timeout=None):
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        sock.connect(path)
        with sock.makefile("rb") as reader:
            yield sock, reader
    finally:
        sock.close()


def rpc(op, **fields):
    with socket_to() as (sock, reader):
        write(sock, {"op": op, **fields})
        return read(reader)


def result(response):
    if "error" in response:
        raise RuntimeError(response["error"])
    return response["ok"]


def service(target, request, parent=None):
    with socket_to() as (sock, reader):
        write(sock, {"op": "connect", "to": target, "parent": parent})
        reply = read(reader)
        if "error" in reply:
            return reply
        result(reply)
        write(sock, request)
        return read(reader)


def serve(handler, *, pass_socket=False):
    while True:
        try:
            with socket_to() as (sock, reader):
                write(sock, {"op": "accept"})
                hello = read(reader)
                result(hello)
                request = read(reader)
                try:
                    reply = handler(hello["source"], request, sock) if pass_socket else handler(hello["source"], request)
                except Exception:
                    reply = {"error": "operation_failed"}
                write(sock, reply)
        except (OSError, ValueError, RuntimeError):
            time.sleep(0.5)


def authenticate(request, sudo=False):
    identity = result(service("auth", {"op": "verify", "session": request.get("session"), "sudo": request.get("sudo")}))
    if not identity.get("authenticated") or (sudo and not identity.get("sudo")):
        raise RuntimeError("sudo_required" if sudo else "session_required")
    return identity


def endpoint(name, handler):
    path = "/curatorium/endpoint/" + name
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    def process(client):
        with client:
            try:
                with client.makefile("rb") as reader:
                    write(client, handler(read(reader)))
            except Exception:
                try:
                    write(client, {"error": "request_failed"})
                except OSError:
                    pass

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(path)
        os.chmod(path, 0o600)
        listener.listen(socket.SOMAXCONN)
        while True:
            client, _ = listener.accept()
            threading.Thread(target=process, args=(client,), daemon=True).start()

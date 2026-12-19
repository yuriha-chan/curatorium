import json
import os
import socket
import time
import threading
from contextlib import contextmanager

SOCKET = os.environ.get("CURATORIUM_SOCKET", "/curatorium/ipc/s")
LIMIT = 1_048_576


def write(sock, value):
    payload = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
    if len(payload) > LIMIT:
        raise ValueError("message too large")
    sock.sendall(payload)


def write_reply(sock, value):
    try:
        write(sock, value)
    except (ValueError, UnicodeError):
        write(sock, {"error": "response_transport_limit"})


def read(reader):
    line = reader.readline(LIMIT + 1)
    if not line or len(line) > LIMIT or not line.endswith(b"\n"):
        raise ValueError("invalid message frame")
    value = json.loads(line)
    if not isinstance(value, dict):
        raise ValueError("expected JSON object")
    return value


@contextmanager
def socket_to(path=SOCKET, timeout=150):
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
    for _ in range(5):
        with socket_to() as (sock, reader):
            write(sock, {"op": "connect", "to": target, "parent": parent})
            reply = read(reader)
            if reply.get("error") == "service_unavailable":
                time.sleep(0.5)
                continue
            result(reply)
            write(sock, request)
            return read(reader)
    return {"error": "service_unavailable"}


def serve(handler, *, pass_socket=False):
    while True:
        try:
            with socket_to(timeout=150) as (sock, reader):
                write(sock, {"op": "accept"})
                hello = read(reader)
                result(hello)
                request = read(reader)
                try:
                    reply = handler(hello["source"], request, sock) if pass_socket else handler(hello["source"], request)
                except Exception:
                    reply = {"error": "operation_failed"}
                write_reply(sock, reply)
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
    slots = threading.BoundedSemaphore(8)

    def process(client):
        try:
            with client:
                client.settimeout(150)
                try:
                    with client.makefile("rb") as reader:
                        write_reply(client, handler(read(reader)))
                except Exception:
                    try:
                        write(client, {"error": "request_failed"})
                    except OSError:
                        pass
        finally:
            slots.release()

    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(path)
        os.chmod(path, 0o600)
        listener.listen(8)
        while True:
            client, _ = listener.accept()
            if not slots.acquire(blocking=False):
                client.close()
                continue
            threading.Thread(target=process, args=(client,), daemon=True).start()

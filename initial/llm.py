import json
import os
from pathlib import Path
from urllib.parse import urlsplit

from sdk import serve
from network import public_http
from quota import consume

CREDENTIAL = Path("/data/credential.json")


def read_credential():
    try:
        return json.loads(CREDENTIAL.read_text())
    except FileNotFoundError:
        return None


def handle(source, request):
    op = request.get("op")
    if op in ("credential_set", "credential_delete", "credential_status", "credential_check"):
        if source != "root":
            return {"error": "denied"}
        if op == "credential_check":
            response = handle(source, {"op": "complete", "messages": [{"role": "user", "content": "Reply OK."}]})
            return {"ok": {"connected": True}} if "ok" in response else response
        if op == "credential_delete":
            CREDENTIAL.unlink(missing_ok=True)
            return {"ok": True}
        if op == "credential_status":
            current = read_credential()
            return {"ok": {"configured": current is not None,
                           "model": current["model"] if current else None,
                           "endpoint": current["endpoint"] if current else None}}
        token, endpoint, model = (request.get(k) for k in ("token", "endpoint", "model"))
        if not all(isinstance(v, str) and v and "\r" not in v and "\n" not in v for v in (token, endpoint, model)):
            return {"error": "invalid_credential"}
        parts = urlsplit(endpoint)
        if parts.scheme != "https" or not parts.hostname or parts.username or parts.password or parts.query or parts.fragment:
            return {"error": "invalid_endpoint"}
        if len(token) > 8192 or len(endpoint) > 4096 or len(model) > 256:
            return {"error": "invalid_credential"}
        temp = CREDENTIAL.with_suffix(".tmp")
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as stream:
            json.dump({"token": token, "endpoint": endpoint, "model": model}, stream)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, CREDENTIAL)
        return {"ok": True}
    if op != "complete":
        return {"error": "unknown_operation"}
    credential = read_credential()
    if not credential:
        return {"error": "credential_not_configured"}
    messages = request.get("messages")
    if not isinstance(messages, list) or not messages or len(messages) > 32:
        return {"error": "invalid_messages"}
    for message in messages:
        if not isinstance(message, dict) or set(message) != {"role", "content"} or message["role"] not in ("system", "user", "assistant") or not isinstance(message["content"], str):
            return {"error": "invalid_messages"}
    body = json.dumps({"model": credential["model"], "messages": messages, "max_tokens": 2048}).encode()
    if len(body) > 500_000:
        return {"error": "input_limit"}
    if not consume("source:" + source, [("llm-credential", 6)]):
        return {"error": "rate_limited"}
    status, _, raw = public_http("POST", credential["endpoint"], body,
                                {"Authorization": "Bearer " + credential["token"], "Content-Type": "application/json"})
    if not 200 <= status < 300:
        return {"error": "provider_request_failed", "status": status}
    text = json.loads(raw)["choices"][0]["message"]["content"]
    if not isinstance(text, str) or len(text.encode()) > 24_000:
        return {"error": "invalid_completion"}
    return {"ok": text}


if __name__ == "__main__":
    os.umask(0o077)
    serve(handle)

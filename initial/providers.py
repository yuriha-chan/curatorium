import base64
import hashlib
import json
import os
import secrets
import time
import uuid
from pathlib import Path
from urllib.parse import urlencode, urlsplit, parse_qs

import jwt
from network import public_http

DATA = Path("/data")
AUTHORIZE = "https://auth.openai.com/api/accounts/authorize"
TOKEN = "https://auth.openai.com/api/accounts/oauth/token"
JWKS = "https://auth.openai.com/.well-known/jwks.json"
DISCOVERY = "https://auth.openai.com/.well-known/openid-configuration"
RESOURCE = "https://api.openai.com/v1"
CALLBACK = "http://127.0.0.1:1455/auth/callback"
SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
GO = "https://opencode.ai/inference/go"
pending = None


def read_file(name):
    try:
        return json.loads((DATA / name).read_text())
    except FileNotFoundError:
        return None


def save_file(name, value):
    path = DATA / name
    temp = path.with_suffix(".tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "w") as stream:
        json.dump(value, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temp, path)


def request_json(method, url, data=None, headers=None):
    status, _, raw = public_http(method, url, data, headers)
    if not 200 <= status < 300:
        raise ValueError("provider_request_failed")
    result = json.loads(raw)
    if not isinstance(result, dict):
        raise ValueError("invalid_provider_response")
    return result


def form(url, fields):
    return request_json("POST", url, urlencode(fields).encode(), {"Content-Type": "application/x-www-form-urlencoded"})


def bearer(access):
    return {"Authorization": "Bearer " + access}


def host_id():
    host = read_file("chatgpt-host.json")
    if not host:
        host = {"id": "urn:uuid:" + str(uuid.uuid4())}
        save_file("chatgpt-host.json", host)
    return host["id"]


def start_chatgpt(owner):
    global pending
    if not isinstance(owner, str) or not owner:
        raise ValueError("invalid_owner")
    saved = read_file("chatgpt.json")
    client = saved["client_id"] if saved else "dynamic_agent_client"
    verifier = secrets.token_urlsafe(64)
    state = secrets.token_urlsafe(32)
    nonce = secrets.token_urlsafe(32)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    args = {"client_id": client, "ext_agent_host_id": host_id(), "response_type": "code", "redirect_uri": CALLBACK,
            "scope": SCOPES, "resource": RESOURCE, "state": state, "nonce": nonce,
            "code_challenge_method": "S256", "code_challenge": challenge}
    if not saved:
        args["agent_name_hint"] = "Curatorium"
    else:
        args["id_token_hint"] = saved["id_token"]
    pending = {"owner": owner, "state": state, "nonce": nonce, "verifier": verifier, "client": client,
               "subject": saved["subject"] if saved else None, "expiry": time.monotonic() + 600}
    return {"url": AUTHORIZE + "?" + urlencode(args), "expires_in": 600}


def callback_fields(callback, attempt):
    if not isinstance(callback, str) or len(callback) > 16384:
        raise ValueError("invalid_callback")
    uri = urlsplit(callback)
    wanted = urlsplit(CALLBACK)
    if (uri.scheme, uri.netloc, uri.path) != (wanted.scheme, wanted.netloc, wanted.path) or uri.fragment:
        raise ValueError("invalid_callback")
    fields = parse_qs(uri.query, keep_blank_values=True, strict_parsing=True, max_num_fields=16)
    if any(len(v) != 1 for v in fields.values()) or fields.get("state", [None])[0] != attempt["state"]:
        raise ValueError("invalid_state")
    if "error" in fields:
        raise ValueError("authorization_denied")
    code = fields.get("code", [""])[0]
    client = fields.get("client_id", [attempt["client"]])[0]
    if not code or not client.startswith("oaiapp_") or (attempt["client"] != "dynamic_agent_client" and client != attempt["client"]):
        raise ValueError("invalid_callback")
    return code, client


def verify_id_token(raw, client, nonce):
    if not isinstance(raw, str) or len(raw) > 65536:
        raise ValueError("invalid_identity_token")
    header = jwt.get_unverified_header(raw)
    if header.get("alg") != "RS256" or not header.get("kid"):
        raise ValueError("invalid_signing_header")
    keys = request_json("GET", JWKS)["keys"]
    matches = [k for k in keys if k.get("kid") == header["kid"] and k.get("kty") == "RSA"
               and k.get("alg", "RS256") == "RS256" and k.get("use", "sig") == "sig"
               and "verify" in k.get("key_ops", ["verify"])]
    if len(matches) != 1:
        raise ValueError("invalid_signing_key")
    key = jwt.PyJWK.from_dict(matches[0]).key
    if key.key_size < 2048:
        raise ValueError("invalid_signing_key")
    claims = jwt.decode(raw, key, algorithms=["RS256"], issuer="https://auth.openai.com",
                        audience=client, leeway=5, options={"require": ["iss", "aud", "exp", "iat", "sub", "nonce"]})
    if claims["nonce"] != nonce or not isinstance(claims["sub"], str) or not claims["sub"]:
        raise ValueError("invalid_identity")
    return claims


def token_record(response, base, refresh=False):
    scopes = response.get("scope", base.get("scope", "") if refresh else "")
    if not isinstance(scopes, str) or not {"chatgpt.tokens.use.direct", "resource.invoke"}.issubset(set(scopes.split())):
        raise ValueError("plan_permission_required")
    access, renewable = response.get("access_token"), response.get("refresh_token")
    if refresh and not renewable:
        renewable = base.get("refresh_token")
    if not all(isinstance(v, str) and v and len(v) <= 65536 and "\r" not in v and "\n" not in v for v in [access, renewable]):
        raise ValueError("invalid_tokens")
    if response.get("token_type", "").lower() != "bearer":
        raise ValueError("invalid_token_type")
    lifetime = response.get("expires_in")
    if type(lifetime) is not int or lifetime <= 0:
        raise ValueError("invalid_expiry")
    return {**base, "access_token": access, "refresh_token": renewable, "scope": scopes,
            "expires_at": int(time.time()) + lifetime}


def finish_chatgpt(owner, callback):
    global pending
    attempt = pending
    if not attempt or attempt["owner"] != owner or attempt["expiry"] < time.monotonic():
        raise ValueError("authorization_expired")
    code, client = callback_fields(callback, attempt)
    pending = None
    response = form(TOKEN, {"grant_type": "authorization_code", "client_id": client, "code": code,
                            "code_verifier": attempt["verifier"], "redirect_uri": CALLBACK, "resource": RESOURCE})
    claims = verify_id_token(response["id_token"], client, attempt["nonce"])
    if attempt["subject"] is not None and claims["sub"] != attempt["subject"]:
        raise ValueError("account_mismatch")
    base = {"client_id": client, "subject": claims["sub"], "email": claims.get("email"),
            "id_token": response["id_token"]}
    record = token_record(response, base)
    save_file("chatgpt.json", record)
    return {"connected": True, "email": record["email"]}


def chatgpt_access():
    record = read_file("chatgpt.json")
    if not record:
        raise ValueError("chatgpt_not_connected")
    if record["expires_at"] <= int(time.time()) + 60:
        response = form(TOKEN, {"grant_type": "refresh_token", "client_id": record["client_id"],
                                "refresh_token": record["refresh_token"], "resource": RESOURCE})
        record = token_record(response, record, refresh=True)
        save_file("chatgpt.json", record)
    return record["access_token"]


def disconnect_chatgpt():
    global pending
    pending = None
    record = read_file("chatgpt.json")
    confirmed = False
    if record:
        try:
            uri = request_json("GET", DISCOVERY)["revocation_endpoint"]
            parsed = urlsplit(uri)
            if parsed.scheme == "https" and parsed.netloc == "auth.openai.com" and not parsed.fragment:
                status, _, _ = public_http("POST", uri, urlencode({"token": record["refresh_token"],
                    "token_type_hint": "refresh_token", "client_id": record["client_id"]}).encode(),
                    {"Content-Type": "application/x-www-form-urlencoded"})
                confirmed = status == 200
        except Exception:
            pass
    (DATA / "chatgpt.json").unlink(missing_ok=True)
    return {"remote_revoked": confirmed}


def go_connect(key):
    if not isinstance(key, str) or not key or len(key) > 8192 or "\r" in key or "\n" in key:
        raise ValueError("invalid_key")
    request_json("GET", GO + "/v1/usage", headers=bearer(key))
    save_file("opencode-go.json", {"key": key, "sessions": {}})
    return {"connected": True}


def models(provider):
    if provider == "chatgpt":
        doc = request_json("GET", RESOURCE + "/models", headers=bearer(chatgpt_access()))
        return [{"id": m["slug"], "name": m.get("display_name", m["slug"])}
                for m in doc["models"] if m.get("visibility") == "list" and isinstance(m.get("slug"), str)][:100]
    if provider == "opencode-go":
        record = read_file("opencode-go.json")
        if not record:
            raise ValueError("go_not_connected")
        document = request_json("GET", GO + "/v1/models", headers=bearer(record["key"]))
        entries = document.get("data", document.get("models", []))
        return [{"id": m["id"], "name": m.get("name", m["id"])}
                for m in entries if isinstance(m, dict) and m.get("type") == "chat" and isinstance(m.get("id"), str)][:100]
    raise ValueError("unknown_provider")


def select(provider, model):
    if not isinstance(model, str) or not model or len(model) > 256:
        raise ValueError("invalid_model")
    if model not in {m["id"] for m in models(provider)}:
        raise ValueError("model_not_available")
    save_file("active-provider.json", {"provider": provider, "model": model})


def infer(provider, model, source, messages):
    if provider == "chatgpt":
        access = chatgpt_access()
        payload = json.dumps({"model": model, "input": messages, "store": False, "stream": True}).encode()
        headers = {"Authorization": "Bearer " + access, "Content-Type": "application/json"}
        status, _, raw = public_http("POST", RESOURCE + "/responses", payload, headers)
        if status != 200:
            raise ValueError("provider_request_failed")
        chunks, complete = [], False
        for line in raw.splitlines():
            if not line.startswith(b"data:"):
                continue
            event = json.loads(line[5:].strip())
            kind = event.get("type")
            if kind == "response.output_text.delta":
                chunks.append(event["delta"])
            elif kind in ("response.failed", "response.incomplete", "error"):
                raise ValueError("provider_request_failed")
            elif kind == "response.completed":
                complete = True
        if not complete:
            raise ValueError("incomplete_stream")
        return "".join(chunks)
    if provider == "opencode-go":
        record = read_file("opencode-go.json")
        if not record:
            raise ValueError("go_not_connected")
        if source not in record["sessions"]:
            record["sessions"][source] = "ses_" + uuid.uuid4().hex
            save_file("opencode-go.json", record)
        headers = {"Authorization": "Bearer " + record["key"], "Content-Type": "application/json",
                   "x-opencode-session": record["sessions"][source]}
        result = request_json("POST", GO + "/openai/v1/chat/completions",
            json.dumps({"model": model, "messages": messages, "max_tokens": 2048}).encode(), headers)
        return result["choices"][0]["message"]["content"]
    raise ValueError("unknown_provider")


def status():
    chatgpt, go, active = read_file("chatgpt.json"), read_file("opencode-go.json"), read_file("active-provider.json")
    return {"chatgpt": {"connected": bool(chatgpt), "email": chatgpt.get("email") if chatgpt else None},
            "opencode-go": {"connected": bool(go)}, "active": active}

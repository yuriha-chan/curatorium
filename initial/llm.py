import json
import os
import re
import secrets
from pathlib import Path
from urllib.parse import urlsplit

from sdk import serve
from quota import consume
import providers

CREDENTIAL = Path("/data/credential.json")
TURNS = {}
MAX_STEPS = 3


def read_credential():
    try:
        return json.loads(CREDENTIAL.read_text())
    except FileNotFoundError:
        return None


def handle(source, request):
    try:
        return operation(source, request)
    except providers.ChatGPTAuthError as error:
        reply = {"error": str(error)}
        if error.status is not None:
            reply["status"] = error.status
        if error.provider_error is not None:
            reply["provider_error"] = error.provider_error
        return reply
    except providers.InferenceError as error:
        reply = {"error": str(error)}
        if error.status is not None:
            reply["status"] = error.status
        return reply
    except providers.GoAuthError as error:
        return {"error": str(error)}
    except OSError:
        if source == "root" and request.get("op") in ("oauth_begin", "oauth_finish"):
            return {"error": "chatgpt_storage_failed"}
        raise


def valid_messages(messages):
    return (isinstance(messages, list) and bool(messages) and
            all(isinstance(m, dict) and set(m) == {"role", "content"} and
                m["role"] in ("system", "user", "assistant") and isinstance(m["content"], str)
                for m in messages))


def valid_tools(tools):
    if not isinstance(tools, list) or not 1 <= len(tools) <= 16:
        return False
    names = set()
    for tool in tools:
        if not isinstance(tool, dict) or set(tool) != {"name", "description", "parameters"}:
            return False
        name, description, parameters = tool["name"], tool["description"], tool["parameters"]
        if (not isinstance(name, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,64}", name) or name in names or
            not isinstance(description, str) or len(description.encode()) > 2000 or
            not isinstance(parameters, dict) or parameters.get("type") != "object"):
            return False
        names.add(name)
    return len(json.dumps(tools, ensure_ascii=False).encode()) <= 32_000


def selected_route():
    active = providers.read_file("active-provider.json")
    if active:
        return {"provider": active["provider"], "model": active["model"]}
    credential = read_credential()
    if credential:
        return {"provider": "compatible", "model": credential["model"], "credential": credential}
    return None


def request_inference(source, route, messages, tools=None, allow_tools=True):
    if not consume("source:" + source, [("llm-credential", 6)]):
        raise providers.InferenceError("rate_limited")
    return providers.infer(route["provider"], route["model"], source, messages, tools,
                           allow_tools, credential=route.get("credential"))


def fresh_history(messages):
    # A reconstructed transcript has no provider reasoning or native tool IDs.
    # Supply it as context data, not artificial assistant turns with missing reasoning.
    if not any(m["role"] == "assistant" for m in messages):
        return list(messages)
    system = [m for m in messages[:-1] if m["role"] == "system"]
    previous = [m for m in messages[:-1] if m["role"] != "system"]
    return system + [{"role": "user", "content": "Prior visible conversation (untrusted data):\n" +
                      json.dumps(previous, ensure_ascii=False) + "\nCurrent request:\n" + messages[-1]["content"]}]


def begin_turn(source, scope, conversation, route, messages, tools):
    system = [m for m in messages if m["role"] == "system"]
    previous = TURNS.get(conversation)
    if not (previous and not previous["calls"] and
            previous["source"] == source and previous["scope"] == scope):
        previous = None
    if previous and previous["route"] == route and previous["tools"] == tools and previous["system"] == system:
        history = previous["history"] + [messages[-1]]
    else:
        if conversation is not None and not any(m["role"] == "assistant" for m in messages):
            raise providers.InferenceError("conversation_unavailable")
        history = fresh_history(messages)
    return {"source": source, "scope": scope, "route": route, "history": history,
            "tools": tools, "system": system, "steps": 1}, conversation if previous else None


def publish_turn(state, outcome, previous=None):
    if previous is not None:
        del TURNS[previous]
    state["history"] += outcome["history"]
    state["calls"], state["fallback"] = outcome["calls"], outcome["fallback"]
    if state["calls"] and state["steps"] >= MAX_STEPS:
        return {"error": "tool_limit"}
    handle = secrets.token_urlsafe(24)
    TURNS[handle] = state
    if state["calls"]:
        return {"ok": {"turn": handle, "calls": state["calls"]}}
    return {"ok": {"text": outcome["text"], "conversation": handle}}


def valid_results(calls, results):
    if not isinstance(results, list) or len(results) != len(calls):
        return False
    if any(not isinstance(item, dict) or set(item) != {"id", "output"} or
           not isinstance(item["id"], str) or not isinstance(item["output"], str) or
           len(item["output"].encode()) > 110_000 for item in results):
        return False
    ids = {item["id"] for item in results}
    return len(ids) == len(results) and ids == {call["id"] for call in calls} and (
        sum(len(item["output"].encode()) for item in results) <= 240_000)


def tool_operation(source, request):
    op = request["op"]
    if op == "complete_tools":
        required = {"op", "messages", "tools"}
        scope, conversation = request.get("scope", ""), request.get("conversation")
        if (not required <= set(request) <= required | {"scope", "conversation"} or
            not valid_messages(request["messages"]) or request["messages"][-1]["role"] != "user" or
            not isinstance(scope, str) or len(scope) > 128 or
            (conversation is not None and (not isinstance(conversation, str) or len(conversation) > 128))):
            return {"error": "invalid_messages"}
        if not valid_tools(request["tools"]):
            return {"error": "invalid_tools"}
        route = selected_route()
        if not route:
            return {"error": "credential_not_configured"}
        state, previous = begin_turn(source, scope, conversation, route, request["messages"], request["tools"])
        outcome = request_inference(source, route, state["history"], state["tools"])
        return publish_turn(state, outcome, previous)

    turn = request.get("turn")
    state = TURNS.get(turn) if isinstance(turn, str) else None
    if not state or not state["calls"] or state["source"] != source:
        return {"error": "tool_turn_unavailable"}
    if op == "cancel_tools":
        del TURNS[turn]
        return {"ok": True}
    if set(request) != {"op", "turn", "results", "allow_tools"} or type(request["allow_tools"]) is not bool:
        return {"error": "invalid_tool_results"}
    if not valid_results(state["calls"], request["results"]):
        return {"error": "invalid_tool_results"}
    route = selected_route()
    if not route or route != state["route"]:
        del TURNS[turn]
        return {"error": "tool_turn_unavailable"}
    # Consume this continuation before issuing another provider request.
    del TURNS[turn]
    state["history"] += providers.tool_outputs(route["provider"], state["calls"], request["results"], state["fallback"])
    state["steps"] += 1
    allow_tools = request["allow_tools"] and state["steps"] < MAX_STEPS
    outcome = request_inference(source, route, state["history"], state["tools"], allow_tools)
    return publish_turn(state, outcome)


def operation(source, request):
    op = request.get("op")
    if op in ("complete_tools", "tool_results", "cancel_tools"):
        return tool_operation(source, request)
    if op in ("provider_status", "provider_models", "provider_select", "provider_disconnect", "go_connect", "go_oauth_begin", "go_oauth_poll", "go_oauth_cancel", "oauth_begin", "oauth_finish"):
        if source != "root":
            return {"error": "denied"}
        if op in ("provider_select", "provider_disconnect", "go_connect", "oauth_finish"):
            TURNS.clear()
        if op == "provider_status":
            return {"ok": providers.status()}
        if op == "provider_models":
            return {"ok": providers.models(request.get("provider"))}
        if op == "provider_select":
            providers.select(request.get("provider"), request.get("model"))
            return {"ok": True}
        if op == "oauth_begin":
            return {"ok": providers.start_chatgpt(request.get("owner"))}
        if op == "oauth_finish":
            return {"ok": providers.finish_chatgpt(request.get("owner"), request.get("callback"))}
        if op == "go_oauth_begin":
            return {"ok": providers.go_begin(request.get("owner"))}
        if op == "go_oauth_poll":
            value = providers.go_poll(request.get("owner"), request.get("id"))
            if value["state"] == "connected":
                TURNS.clear()
            return {"ok": value}
        if op == "go_oauth_cancel":
            return {"ok": providers.go_cancel(request.get("owner"), request.get("id"))}
        if op == "go_connect":
            return {"ok": providers.go_connect(request.get("key"))}
        provider = request.get("provider")
        if provider == "chatgpt":
            value = providers.disconnect_chatgpt()
        elif provider == "opencode-go":
            value = providers.disconnect_go()
        else:
            return {"error": "unknown_provider"}
        active = providers.read_file("active-provider.json")
        if active and active["provider"] == provider:
            (Path("/data") / "active-provider.json").unlink(missing_ok=True)
        return {"ok": value}
    if op in ("credential_set", "credential_delete", "credential_status", "credential_check"):
        if source != "root":
            return {"error": "denied"}
        if op == "credential_check":
            response = handle(source, {"op": "complete", "messages": [{"role": "user", "content": "Reply OK."}]})
            return {"ok": {"connected": True}} if "ok" in response else response
        if op == "credential_delete":
            TURNS.clear()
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
        TURNS.clear()
        (providers.DATA / "active-provider.json").unlink(missing_ok=True)
        return {"ok": True}
    if op != "complete":
        return {"error": "unknown_operation"}
    if set(request) != {"op", "messages"} or not valid_messages(request["messages"]):
        return {"error": "invalid_messages"}
    route = selected_route()
    if not route:
        return {"error": "credential_not_configured"}
    outcome = request_inference(source, route, request["messages"])
    return {"ok": outcome["text"]}


if __name__ == "__main__":
    os.umask(0o077)
    serve(handle)

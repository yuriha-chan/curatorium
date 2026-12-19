import hashlib
import json
import secrets
import threading
import time
from pathlib import Path

from sdk import endpoint, rpc, result, authenticate, service
from dialogue_tools import PROMPT, dialogue_turn


CONVERSATIONS = {}


class Conversation:
    def __init__(self, scope, history):
        self.scope = scope
        self.history = list(history)
        self.native = []
        self.route = None
        self.lock = threading.Lock()

    def input(self, route, text, configuration):
        current = {"current_configuration": configuration, "user_request": text}
        if self.route == route and self.native:
            prefix = self.native
        else:
            prefix = [{"role": "system", "content": PROMPT}]
            if self.history:
                current["prior_conversation_untrusted"] = self.history
        return prefix + [{"role": "user", "content": json.dumps(current, ensure_ascii=False)}]

    def commit(self, route, text, outcome):
        self.history += [{"role": "user", "content": text}, *outcome["events"]]
        self.native = outcome["history"] or []
        self.route = route if self.native else None


def open_conversation(scope, handle, history):
    if handle is not None:
        state = CONVERSATIONS.get(handle)
        if not state or state.scope != scope:
            raise ValueError("conversation_unavailable")
    else:
        state = Conversation(scope, history)
        handle = secrets.token_urlsafe(24)
    if not state.lock.acquire(blocking=False):
        raise ValueError("conversation_busy")
    return handle, state


def messages():
    while True:
        try:
            message = result(rpc("receive"))
            if message:
                if message["from"] == "$scheduler":
                    Path("/data/activity.txt").write_text(str(message["body"]))
                    rpc("activity", title="定期活動の通知を処理した", state="done", parent=message.get("event_id"))
        except (OSError, ValueError, RuntimeError):
            pass
        time.sleep(1)


def handle(request):
    try:
        identity = authenticate(request)
    except (RuntimeError, OSError, ValueError):
        return {"error": "session_required"}
    op = request.get("op")
    if op == "events_read":
        return rpc("events_read")
    if op == "events_stream":
        return rpc("events_stream", after=request.get("after"))
    if op == "models":
        return service("llm", {"op": "available_models"})
    if op != "chat":
        return {"error": "unknown_operation"}
    text = request.get("text")
    history = request.get("history", [])
    conversation = request.get("conversation")
    if conversation is not None and (not isinstance(conversation, str) or len(conversation) > 128):
        return {"error": "invalid_history"}
    if not isinstance(text, str) or not text.strip() or len(text.encode()) > 16_384:
        return {"error": "invalid_text"}
    if not isinstance(history, list) or any(
        not isinstance(m, dict) or set(m) != {"role", "content"} or
        m["role"] not in ("user", "assistant") or not isinstance(m["content"], str) for m in history):
        return {"error": "invalid_history"}
    selection = request.get("selection")
    if selection is not None and (not isinstance(selection, dict) or set(selection) != {"provider", "model"} or
                                  not all(isinstance(v, str) for v in selection.values())):
        return {"error": "invalid_model"}
    scope = hashlib.sha256(("curatorium-dialogue:" + identity["session_id"]).encode()).hexdigest()
    try:
        handle, state = open_conversation(scope, conversation, history)
    except ValueError as error:
        return {"error": str(error)}
    started = None
    try:
        started = rpc("activity", title="対話への応答を作成", state="start").get("ok")
        resolved = service("llm", {"op": "resolve_model", "selection": selection}, parent=started)
        if "error" in resolved:
            answer = resolved
        else:
            route = result(resolved)
            configuration = rpc("design_context").get("ok", {})
            inputs = state.input(route, text, configuration)
            answer = dialogue_turn(inputs, route, configuration, started, handle)
            if "ok" in answer:
                outcome = answer["ok"]
                state.commit(route, text, outcome)
                CONVERSATIONS[handle] = state
                public = {"text": outcome["text"], "conversation": handle,
                          "model": {"provider": route["provider"], "model": route["model"]}}
                if "proposal_id" in outcome:
                    public["proposal_id"] = outcome["proposal_id"]
                answer = {"ok": public}
        rpc("activity", title="応答を返した" if "ok" in answer else "応答を取得できなかった",
            state="done" if "ok" in answer else "error", parent=started)
        return answer
    except (RuntimeError, OSError, ValueError):
        rpc("activity", title="応答を取得できなかった", state="error", parent=started)
        return {"error": "completion_failed"}
    finally:
        state.lock.release()


if __name__ == "__main__":
    threading.Thread(target=messages, daemon=True).start()
    endpoint("user.sock", handle)

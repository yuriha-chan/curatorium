import json
import os
import secrets
import threading
import time
from pathlib import Path

from sdk import endpoint, rpc, result, authenticate, service, write, Cancellation, Cancelled, cancel_on_disconnect
from dialogue_tools import PROMPT, dialogue_turn
import workspace


HISTORY_FILE = Path("/data/conversation.json")
GENERATION = threading.Lock()
ACTIVE_LOCK = threading.Lock()
ACTIVE = None
STATE = None


class Conversation:
    def __init__(self, history=(), handle=None):
        self.handle = handle or secrets.token_urlsafe(24)
        self.history = list(history)
        self.native = []
        self.route = None

    def input(self, route, text, configuration, prior=None):
        current = {"current_configuration": configuration, "user_request": text}
        if self.route == route and self.native:
            prefix = self.native
        else:
            prefix = [{"role": "system", "content": PROMPT}]
            previous = self.history if prior is None else prior
            if previous:
                current["prior_conversation_untrusted"] = previous
        return prefix + [{"role": "user", "content": json.dumps(current, ensure_ascii=False)}]

    def commit(self, route, text, outcome):
        self.history += [{"role": "user", "content": text}, *outcome["events"]]
        self.native = outcome["history"] or []
        self.route = route if self.native else None

    def save(self):
        temp = HISTORY_FILE.with_name(HISTORY_FILE.name + ".tmp")
        fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "w") as stream:
            json.dump({"handle": self.handle, "history": self.history}, stream, ensure_ascii=False)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temp, HISTORY_FILE)

    @classmethod
    def load(cls):
        try:
            record = json.loads(HISTORY_FILE.read_text())
        except FileNotFoundError:
            return cls()
        return cls(record["history"], record["handle"])

    def visible(self):
        return [event for event in self.history if event.get("role") in ("user", "assistant", "error")]


def messages():
    while True:
        try:
            message = result(rpc("receive"))
            if message and message["from"]["type"] == "$scheduler":
                Path("/data/activity.txt").write_text(str(message["body"]))
                rpc("activity", title="定期活動の通知を処理した", state="done", parent=message.get("event_id"))
        except (OSError, ValueError, RuntimeError):
            pass
        time.sleep(1)


def handle(request, client=None):
    global STATE
    try:
        authenticate(request)
    except (RuntimeError, OSError, ValueError):
        return {"error": "session_required"}
    op = request.get("op")
    if op == "events_read":
        return rpc("events_read", before=request.get("before"), limit=request.get("limit"))
    if op == "events_stream":
        return rpc("events_stream", after=request.get("after"), limit=request.get("limit"))
    if op == "models":
        return service("llm", {"op": "available_models"})
    if op in ("workspace_list", "workspace_get", "workspace_put"):
        return workspace.operation(request)
    if op == "history":
        try:
            with ACTIVE_LOCK:
                active = ACTIVE[0] if ACTIVE else None
            return {"ok": {"messages": Conversation.load().visible(), "active": active}}
        except (OSError, ValueError, KeyError, TypeError):
            return {"error": "history_storage_failed"}
    if op == "cancel":
        with ACTIVE_LOCK:
            if ACTIVE and ACTIVE[0] == request.get("request_id"):
                ACTIVE[1].cancel()
                return {"ok": True}
        return {"error": "generation_not_active"}
    if op == "clear_history":
        if not GENERATION.acquire(blocking=False):
            return {"error": "conversation_busy"}
        try:
            STATE = Conversation()
            STATE.save()
            return {"ok": True}
        except (OSError, ValueError):
            STATE = None
            return {"error": "history_storage_failed"}
        finally:
            GENERATION.release()
    if op != "chat":
        return {"error": "unknown_operation"}
    return chat(request, client)


def chat(request, client):
    global STATE, ACTIVE
    text, selection, effort = request.get("text"), request.get("selection"), request.get("effort")
    if not isinstance(text, str) or not text.strip():
        return {"error": "invalid_text"}
    if selection is not None and (not isinstance(selection, dict) or set(selection) != {"provider", "model"} or
                                  not all(isinstance(v, str) for v in selection.values())):
        return {"error": "invalid_model"}
    if effort is not None and effort not in ("none", "minimal", "low", "medium", "high", "xhigh"):
        return {"error": "invalid_effort"}
    request_id = request.get("request_id") or secrets.token_urlsafe(24)
    if not isinstance(request_id, str):
        return {"error": "invalid_request"}
    if not GENERATION.acquire(blocking=False):
        return {"error": "conversation_busy"}
    cancellation = Cancellation()
    with ACTIVE_LOCK:
        ACTIVE = (request_id, cancellation)
    if client is not None:
        threading.Thread(target=cancel_on_disconnect, args=(client, cancellation), daemon=True).start()
    streaming = client is not None and request.get("stream") is True
    started = None
    partial = ""
    committed_user = False

    def emit(frame):
        nonlocal partial
        cancellation.check()
        if frame.get("event") == "text":
            partial = frame["text"]
        elif frame.get("event") == "delta":
            partial += frame["text"]
        if streaming:
            write(client, frame)

    def record(event):
        STATE.history.append(event)
        STATE.save()

    def activity(title, status, parent=None):
        try:
            return rpc("activity", title=title, state=status, parent=parent).get("ok")
        except (OSError, ValueError, RuntimeError):
            return None

    try:
        try:
            if STATE is None:
                STATE = Conversation.load()
            state = STATE
            prior = list(state.history)
            record({"role": "user", "content": text})
            committed_user = True
            started = activity("対話への応答を作成", "start")
            emit({"event": "activity", "title": "対話への応答を作成"})
            configuration = rpc("design_context").get("ok", {})
            resolved = service("llm", {"op": "resolve_model", "selection": selection}, parent=started, cancellation=cancellation)
            cancellation.check()
            if "error" in resolved:
                answer = resolved
            else:
                route = result(resolved)
                inputs = state.input(route, text, configuration, prior)
                answer = dialogue_turn(inputs, route, configuration, started, state.handle,
                                       effort=effort, emit=emit if streaming else None, cancellation=cancellation, on_event=record)
                if "ok" in answer:
                    outcome = answer["ok"]
                    state.native = outcome["history"] or []
                    state.route = route if state.native else None
                    activity("応答を返した", "done", started)
                    return {"ok": {"text": outcome["text"], "conversation": state.handle,
                                   "model": {"provider": route["provider"], "model": route["model"]},
                                   "proposal_ids": outcome.get("proposal_ids", [])}}
            error = answer.get("error", "completion_failed")
        except Cancelled:
            error = "generation_cancelled"
        except (RuntimeError, OSError, ValueError, KeyError, TypeError, AttributeError):
            error = "generation_cancelled" if cancellation.cancelled else "completion_failed"
        except Exception:
            error = "completion_failed"
        try:
            if STATE is not None:
                STATE.native, STATE.route = [], None
                if not committed_user:
                    record({"role": "user", "content": text})
                if partial:
                    record({"role": "assistant", "content": partial})
                record({"role": "error", "content": error})
            activity("応答を中断した" if error == "generation_cancelled" else "応答を取得できなかった", "error", started)
            return {"error": error}
        except (OSError, ValueError):
            return {"error": "history_storage_failed"}
    finally:
        with ACTIVE_LOCK:
            ACTIVE = None
        GENERATION.release()


if __name__ == "__main__":
    os.umask(0o077)
    threading.Thread(target=messages, daemon=True).start()
    endpoint("user.sock", handle, pass_socket=True)

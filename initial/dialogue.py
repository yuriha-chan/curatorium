import hashlib
import threading
import time
from pathlib import Path

from sdk import endpoint, rpc, result, authenticate
from dialogue_tools import dialogue_turn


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
    if op != "chat":
        return {"error": "unknown_operation"}
    text = request.get("text")
    history = request.get("history", [])
    conversation = request.get("conversation")
    if conversation is not None and (not isinstance(conversation, str) or len(conversation) > 128):
        return {"error": "invalid_history"}
    if not isinstance(text, str) or not text.strip() or len(text.encode()) > 16_384:
        return {"error": "invalid_text"}
    if not isinstance(history, list) or len(history) > 20 or any(
        not isinstance(m, dict) or set(m) != {"role", "content"} or
        m["role"] not in ("user", "assistant") or not isinstance(m["content"], str) for m in history):
        return {"error": "invalid_history"}
    if sum(len(m["content"].encode()) for m in history) > 64_000:
        return {"error": "invalid_history"}
    started = rpc("activity", title="対話への応答を作成", state="start").get("ok")
    try:
        scope = hashlib.sha256(("curatorium-dialogue:" + identity["session_id"]).encode()).hexdigest()
        answer = dialogue_turn(text, history, started, scope, conversation)
        rpc("activity", title="応答を返した" if "ok" in answer else "応答を取得できなかった",
            state="done" if "ok" in answer else "error", parent=started)
        return answer
    except (RuntimeError, OSError, ValueError):
        rpc("activity", title="応答を取得できなかった", state="error", parent=started)
        return {"error": "completion_failed"}


if __name__ == "__main__":
    threading.Thread(target=messages, daemon=True).start()
    endpoint("user.sock", handle)

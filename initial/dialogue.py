import threading
import time
from pathlib import Path

from sdk import endpoint, rpc, service, result


def messages():
    while True:
        try:
            message = result(rpc("receive"))
            if message:
                if message["from"] == "$scheduler":
                    Path("/data/activity.txt").write_text(str(message["body"]))
        except (OSError, ValueError, RuntimeError):
            pass
        time.sleep(1)


def handle(request):
    text = request.get("text")
    if not isinstance(text, str) or len(text.encode()) > 16_384:
        return {"error": "invalid_text"}
    return service("llm", {"op": "complete", "messages": [{"role": "user", "content": text}]})


if __name__ == "__main__":
    threading.Thread(target=messages, daemon=True).start()
    endpoint("user.sock", handle)

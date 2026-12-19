import time

from sdk import rpc, result


def main():
    while True:
        try:
            message = result(rpc("receive"))
            if message and message["from"] == "$scheduler":
                body = message["body"]
                if isinstance(body, dict) and body.get("type") == "decide":
                    target = next(iter(body["targets"]), None)
                    delivery = {"to": target, "body": {"type": "heartbeat", "at": int(time.time())}} if target else None
                    rpc("schedule_decision", nonce=body["nonce"], delivery=delivery, parent=message.get("event_id"))
        except (OSError, ValueError, RuntimeError):
            pass
        time.sleep(1)


if __name__ == "__main__":
    main()

import json
import socket
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
import dialogue
import dialogue_tools
import providers
import root
import sdk
import workspace


class DialogueWorkflowTest(unittest.TestCase):
    def test_persistent_history_across_sessions_and_clear(self):
        with tempfile.TemporaryDirectory() as path, patch.object(dialogue, "HISTORY_FILE", Path(path, "conversation.json")), patch.object(dialogue, "STATE", None):
            state = dialogue.Conversation([{"role": "user", "content": "hello"}, {"role": "assistant", "content": "reply"}])
            state.save()
            with patch.object(dialogue, "authenticate", side_effect=[{"session_id": "one"}, {"session_id": "two"}, {"session_id": "two"}, {"session_id": "two"}]):
                self.assertEqual(dialogue.handle({"op": "history"})["ok"]["messages"], state.visible())
                self.assertEqual(dialogue.handle({"op": "history"})["ok"]["messages"], state.visible())
                self.assertEqual(dialogue.handle({"op": "clear_history"}), {"ok": True})
                self.assertEqual(dialogue.handle({"op": "history"})["ok"]["messages"], [])

    def test_workspace_exports_and_snapshots_sources(self):
        with tempfile.TemporaryDirectory() as path, patch.object(workspace, "ROOT", path):
            manifest = {"name": "worker", "files": {"main.py": "print(1)"}, "security": "private"}
            workspace.export_definition({"manifest": manifest}, "worker")
            self.assertEqual(workspace.read_file("worker/files/main.py"), b"print(1)")
            workspace.write_file("worker/files/main.py", b"print(2)")
            change = {"action": "define", "manifest_file": "worker/manifest.json", "file_sources": {"main.py": "worker/files/main.py"}}
            with patch.object(dialogue_tools, "rpc", return_value={"ok":"id"}) as rpc:
                self.assertEqual(dialogue_tools.call_tool("propose", {"title":"Update", "message":"Review", "changes":[change]}, {}, 1), {"ok": "id"})
            snapshot = rpc.call_args.kwargs["changes"][0]["manifest"]
            workspace.write_file("worker/files/main.py", b"print(3)")
            self.assertEqual(snapshot["files"]["main.py"], "print(2)")
            Path(path,"link").symlink_to("/etc/passwd")
            with self.assertRaises(OSError):
                workspace.read_file("link")
            with self.assertRaises(ValueError):
                workspace.read_file("../outside")

    def test_streaming_effort_and_non_json_provider_error(self):
        request = {}
        received = []
        lines = [b'data: {"type":"response.output_text.delta","delta":"one"}\n',
                 b'data: {"type":"response.output_text.delta","delta":" two"}\n',
                 b'data: {"type":"response.completed","response":{"output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"one two"}]}]}}\n']
        def http(method, url, data, headers, **options):
            request.update(json.loads(data))
            for line in lines: options["on_line"](line)
            return 200, "text/event-stream", b"".join(lines)
        credential = {"token":"token","endpoint":"https://example.com/v1/responses"}
        with patch.object(providers,"public_http",side_effect=http):
            result = providers.infer("compatible","model","dialogue",[{"role":"user","content":"x"}], credential=credential,
                                     effort="high",on_text=received.append)
        self.assertEqual(received,["one"," two"])
        self.assertEqual(result["text"],"one two")
        self.assertEqual(request["reasoning"],{"effort":"high"})
        with patch.object(providers,"public_http",return_value=(200,"text/html",b"<html>overloaded</html>")):
            with self.assertRaisesRegex(providers.InferenceError,"invalid_provider_response"):
                providers.infer("compatible","model","dialogue",[{"role":"user","content":"x"}],credential=credential)

    def test_review_whole_set_with_security_premises_and_preferences(self):
        proposal = {"actor": "dialogue", "id": "p", "epoch": 2, "status": "pending", "stale":False, "commit":"candidate", "changes": [
            {"action": "state", "name": "worker", "running": True},
            {"action": "access", "from": "worker", "to": "llm", "allow": True}]}
        def rpc(op, **fields):
            if op == "proposal":
                return {"ok": proposal}
            if op == "status":
                return {"ok": {"epoch": 2, "access": []}}
            if op == "definition":
                return {"ok": {"manifest": {"files": {"source.py": "protected"}, "security": "contract",
                                             "endpoint": None}}}
            return {"ok": True}
        with patch.object(root, "rpc", side_effect=rpc) as core, patch.object(root, "service", return_value={"ok": "advice"}) as service:
            self.assertEqual(root.review("p", "日本語", "簡潔"), {"ok": True})
        self.assertEqual(service.call_count, 1)
        messages = service.call_args.args[1]["messages"]
        self.assertIn("generation-bound Unix socket", messages[0]["content"])
        context = json.loads(messages[1]["content"])
        self.assertEqual(context["proposal"]["changes"], proposal["changes"])
        self.assertEqual(context["review_preferences"], {"language": "日本語", "length": "簡潔"})
        self.assertNotIn("files", context["related_definitions"]["llm"]["manifest"])
        self.assertIn("files", context["related_definitions"]["worker"]["manifest"])
        review = next(call for call in core.call_args_list if call.args[0] == "record_review")
        self.assertEqual(review.kwargs["epoch"], 2)

    def test_cancellation_unblocks_active_socket(self):
        left,right=socket.socketpair()
        with left,right:
            token=sdk.Cancellation()
            received=[]
            ready=threading.Event()
            def worker():
                with token.watch(left):
                    ready.set()
                    received.append(left.recv(1))
            thread=threading.Thread(target=worker)
            thread.start()
            ready.wait(2)
            token.cancel()
            thread.join(2)
            self.assertEqual(received,[b""])
            with self.assertRaises(sdk.Cancelled):
                token.check()


if __name__ == "__main__":
    unittest.main()

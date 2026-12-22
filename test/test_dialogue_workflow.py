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
import conversation
import dialogue_tools
import providers
import root
import sdk
import workspace


class DialogueWorkflowTest(unittest.TestCase):
    def test_persistent_history_across_sessions_and_clear(self):
        with tempfile.TemporaryDirectory() as path, patch.object(conversation, "DATABASE", Path(path, "history.sqlite3")), patch.object(workspace, "ROOT", path):
            with patch.object(dialogue, "authenticate", return_value={"session_id": "one"}):
                cid = dialogue.handle({"op": "conversations"})["ok"][0]["id"]
                second = dialogue.handle({"op": "conversation_create"})["ok"]
                conversation.append(cid, {"role": "user", "content": "hello"})
                conversation.append(cid, {"role": "assistant", "content": "reply"})
                req = {"op": "history", "conversation": cid}
                self.assertEqual(len(dialogue.handle(req)["ok"]["messages"]), 2)
                self.assertEqual(dialogue.handle({"op":"history","conversation":second})["ok"]["messages"], [])
                dialogue.handle({"op":"conversation_settings", "conversation":cid,"selection":{"provider":"chatgpt","model":"a"},"effort":"high"})
                self.assertEqual(dialogue.handle(req)["ok"]["effort"], "high")
                self.assertEqual(dialogue.handle({"op":"clear_history","conversation":cid}), {"ok":True})
                self.assertEqual(dialogue.handle(req)["ok"]["messages"], [])
                self.assertEqual(conversation.append(cid, {"role":"user","content":"next"}), 3)

    def test_context_reload_usage_and_image_inputs(self):
        with tempfile.TemporaryDirectory() as path, patch.object(conversation,"DATABASE",Path(path,"history.sqlite3")), patch.object(workspace,"ROOT",path):
            cid = conversation.create()
            png = b"\x89PNG\r\n\x1a\nfixture"
            workspace.write_file("attachment/sample.png",png)
            conversation.append(cid, {"role":"user","content":"Inspect ![image](/shared/attachment/sample.png)"})
            route={"provider":"chatgpt","model":"a","context":"session"}
            observed=[]
            def inference(target, request, **kwargs):
                observed.append(request["input"])
                if len(observed)==1:
                    return {"ok":{"calls":[{"id":"call_1","name":"shell","arguments":{"command":"write context"}}],
                                  "history":[],"fallback":False,"usage":{"input_tokens":32000,"cached_tokens":24000}}}
                return {"ok":{"calls":[],"history":[],"text":"done","usage":{"input_tokens":100,"cached_tokens":None}}}
            def rewrite(*args,**kwargs):
                workspace.write_file("context/summary.md",b"Immutable summary")
                workspace.write_file(conversation.context_path(cid),b"@/shared/context/summary.md\n!messages[2-]\n!contextUsage\n")
                return {"ok":"![image](/shared/attachment/sample.png)"}
            with patch.object(dialogue_tools,"service",side_effect=inference), patch.object(dialogue_tools,"call_tool",side_effect=rewrite), patch.object(dialogue_tools,"rpc",return_value={"ok":1}):
                answer=dialogue_tools.dialogue_turn(lambda:conversation.inputs(cid,route,"prompt",{}),route,{},None,str(cid),
                                                      on_event=lambda event:conversation.append(cid,event),on_usage=lambda usage:conversation.usage(cid,usage))
            self.assertEqual(answer["ok"]["text"],"done")
            self.assertIn("input_image",json.dumps(observed[0]))
            self.assertIn("Immutable summary",json.dumps(observed[1]))
            self.assertNotIn("Inspect",json.dumps(observed[1]))
            self.assertIn("input_image",json.dumps(observed[1]))
            self.assertIn("24000",json.dumps(observed[1]))
            self.assertEqual(conversation.preferences(cid)["usage"],{"input_tokens":100,"cached_tokens":None})
            workspace.write_file(conversation.context_path(cid),b"@/data/secret")
            with self.assertRaisesRegex(ValueError,"invalid_context_definition"):
                conversation.inputs(cid,route,"prompt",{})

    def test_upload_binary_and_report_failure(self):
        with tempfile.TemporaryDirectory() as path, patch.object(workspace,"ROOT",path):
            req={"op":"workspace_put","path":"attachment/data.bin","data":"AGFiYw=="}
            self.assertEqual(workspace.operation(req),{"ok":True})
            self.assertEqual(workspace.operation({"op":"workspace_get","path":req["path"]})["ok"]["data"],req["data"])
            Path(path,"alias").symlink_to("/tmp")
            denied=workspace.operation({**req,"path":"alias/data.bin"})
            self.assertEqual(denied["error"],"workspace_operation_failed")
            self.assertTrue(denied["detail"])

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
                 b'data: {"type":"response.completed","response":{"usage":{"input_tokens":32000,"input_tokens_details":{"cached_tokens":24000}},"output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"one two"}]}]}}\n']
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
        self.assertEqual(result["usage"],{"input_tokens":32000,"cached_tokens":24000})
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
        for requirement in (
            "every named secret has its own explicit consumer type/instance",
            "not a wildcard grant to other secrets",
            "future definition, grant or service policy change requires its own authorization",
            "not in themselves findings",
            "actual reachable",
            "specific configuration precondition to verify",
            "absence of a rate limit, quota, retention period or fixed execution deadline",
            "materially increased by the proposed changes",
            "Existing risks are relevant only insofar as they participate in such a change",
            "Rigorously verify that the security guarantees declared by a service hold under reachable",
            "claims to verify, not as premises",
            "not as an independent specification to enforce",
            "a general review of functional correctness or design choices",
            "trust placed",
            "in the requesting principal, the resources affected",
            "reachable triggering condition",
            "resulting adverse effect",
            "state it as a specific question",
            "If there are no supported findings, say so",
        ):
            self.assertIn(requirement, messages[0]["content"])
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

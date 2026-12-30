import base64
import io
import json
import socket
import zipfile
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
    def test_persistent_history_across_sessions(self):
        import agent
        with tempfile.TemporaryDirectory() as path, patch.object(conversation, "DATABASE", Path(path, "history.sqlite3")), patch.object(workspace, "ROOT", path), patch.object(agent,"IDENTITY",Path(path,"agent.json")), patch.object(agent,"RUN",Path(path,"run.json")), patch.object(agent,"SCOPE",None), patch.object(agent,"STATE",{"state":"idle","active":None,"partial":"","activity":"","inbox":0,"seen":0}):
            manager = {"type":"agent-manager","instance":"default","id":"g"}
            scope = {"id":1,"default_context":"!messages[1-]\n"}
            workspace.write_file(conversation.context_path(1),scope["default_context"].encode())
            self.assertEqual(agent.handle(manager,{"op":"initialize","scope":scope}),{"ok":True})
            conversation.append(1,{"role":"user","content":"hello"})
            conversation.append(1,{"role":"assistant","content":"reply"})
            with patch.object(agent, "start_locked"):
                agent.handle(manager, {"op":"deliver", "sender":6, "kind":"message", "text":"agent report", "delivery_id":1})
            agent.handle(manager, {"op":"deliver", "sender":None, "kind":"answer", "text":"user answer", "delivery_id":2})
            messages = agent.handle(manager,{"op":"history"})["ok"]["messages"]
            self.assertEqual([m["role"] for m in messages], ["user", "assistant", "agent", "user"])
            self.assertEqual(messages[2]["sender"], 6)
            inputs = conversation.context_request(1, {}, "prompt")["input"]
            self.assertEqual(inputs[-2]["role"], "user")
            self.assertEqual(inputs[-2]["content"], "[message 5]\n[6 / message]\nagent report")
            self.assertTrue(inputs[-1]["content"].startswith("[message 6]"))
            agent.handle(manager,{"op":"conversation_settings","selection":{"provider":"chatgpt","model":"a"},"effort":"high"})
            self.assertEqual(agent.handle(manager,{"op":"history"})["ok"]["effort"],"high")
            self.assertEqual(conversation.history(1)[1]["role"],"system")
            self.assertEqual(conversation.append(1,{"role":"user","content":"next"}),7)
            self.assertEqual(agent.handle({"type":"agent","instance":"a-2"},{"op":"history"}),{"error":"denied"})

    def test_fork_keeps_context_prefix_and_adds_conversation_notice(self):
        with tempfile.TemporaryDirectory() as path, patch.object(conversation,"DATABASE",Path(path,"history.sqlite3")), patch.object(workspace,"ROOT",path):
            parent = conversation.create(initial="!messages[1-]\n")
            conversation.append(parent, {"role":"user","content":"hello"})
            exported = [conversation.portable_event(e) for e in conversation.history(parent)]
            child = conversation.create(initial="!messages[1-]\n", events=exported)
            route = {"provider":"test","model":"m"}
            before = conversation.context_request(parent, route, "prompt")["input"]
            after = conversation.context_request(child, route, "prompt")["input"]
            self.assertEqual(after[:len(before)], before)
            self.assertEqual(json.loads(after[-1]["content"].split("\n", 1)[1]),
                             {"conversation": child, "context_file": "/shared/" + conversation.context_path(child)})

    def test_context_reload_usage_and_image_inputs(self):
        with tempfile.TemporaryDirectory() as path, patch.object(conversation,"DATABASE",Path(path,"history.sqlite3")), patch.object(workspace,"ROOT",path):
            cid = conversation.create(initial="!messages[1-]\n!contextUsage\n")
            png = b"\x89PNG\r\n\x1a\nfixture"
            workspace.write_file("attachment/sample.png",png)
            conversation.append(cid, {"role":"user","content":"Inspect ![image](/shared/attachment/sample.png)"})
            route={"provider":"chatgpt","model":"a","context":"session"}
            observed=[]
            def inference(target, request, **kwargs):
                observed.append(request["input"])
                if len(observed)==1:
                    return {"ok":{"calls":[{"id":"call_1","name":"shell","arguments":{"command":"write context"}}],
                                  "history":[{"type":"reasoning","encrypted_content":"private"},
                                             {"type":"message","role":"assistant","content":[{"type":"output_text","text":"Checking the context."}]},
                                             {"type":"function_call","call_id":"call_1","name":"shell","arguments":"{}"}],
                                  "fallback":False,"usage":{"input_tokens":32000,"cached_tokens":24000}}}
                return {"ok":{"calls":[],"history":[],"text":"done","usage":{"input_tokens":100,"cached_tokens":None}}}
            def rewrite(*args,**kwargs):
                workspace.write_file("context/summary.md",b"Immutable summary")
                workspace.write_file(conversation.context_path(cid),b"@/shared/context/summary.md\n!messages[3-]\n!contextUsage\n")
                return {"ok":"![image](/shared/attachment/sample.png)"}
            with patch.object(dialogue_tools,"service",side_effect=inference), patch.object(dialogue_tools,"call_tool",side_effect=rewrite), patch.object(dialogue_tools,"rpc",return_value={"ok":1}):
                answer=dialogue_tools.dialogue_turn(lambda:conversation.context_request(cid,route,"prompt"),route,{},None,
                                                      on_event=lambda event:conversation.append(cid,event),on_update=lambda mid,event:conversation.update_event(cid,mid,event),on_usage=lambda usage:conversation.usage(cid,usage))
            self.assertEqual(answer["ok"]["text"],"done")
            batch = next(e for e in conversation.history(cid) if "tool_batch" in e)
            self.assertEqual(conversation.display_message(batch), {"id":3,"role":"assistant","content":"Checking the context."})
            self.assertIn("Checking the context.", json.dumps(observed[1]))
            import agent
            finished = {"active":None, "last_id":"turn", "result":{"ok":True}, "state":"idle",
                        "partial":"", "activity":"", "tool_output_id":batch["id"]}
            client, peer = socket.socketpair()
            with client, peer, patch.object(agent, "SCOPE", {"id":cid}), \
                 patch.object(agent, "STATE", finished), patch.object(agent, "cancel_on_disconnect"), \
                 patch.object(agent, "write") as write:
                self.assertEqual(agent.watch({"request_id":"turn", "after_message":2}, client), {"ok":True})
                write.assert_called_once_with(client, {"event":"message", "message":conversation.display_message(batch)})
            self.assertIn("input_image",json.dumps(observed[0]))
            self.assertIn("Immutable summary",json.dumps(observed[1]))
            self.assertNotIn("Inspect",json.dumps(observed[1]))
            self.assertIn("input_image",json.dumps(observed[1]))
            self.assertIn("24000",json.dumps(observed[1]))
            self.assertEqual(conversation.preferences(cid)["usage"],{"input_tokens":100,"cached_tokens":None})
            workspace.write_file(conversation.context_path(cid),b"!messages[1-]\n@/data/secret")
            with self.assertRaisesRegex(ValueError,"invalid_context_definition"):
                conversation.context_request(cid,route,"prompt")

    def test_context_requires_an_open_message_range(self):
        with tempfile.TemporaryDirectory() as path, patch.object(conversation,"DATABASE",Path(path,"history.sqlite3")), patch.object(workspace,"ROOT",path):
            cid = conversation.create(initial="!messages[1-2]\n!messages[3]\n")
            with self.assertRaisesRegex(ValueError,"^missing_open_message_range$"):
                conversation.context_request(cid,{},"prompt")
            workspace.write_file(conversation.context_path(cid),b"!messages[1-]\n")
            self.assertIn("input",conversation.context_request(cid,{},"prompt"))

    def test_upload_binary_and_report_failure(self):
        with tempfile.TemporaryDirectory() as path, patch.object(workspace,"ROOT",path):
            req={"op":"workspace_put","path":"attachment/data.bin","data":"AGFiYw=="}
            self.assertEqual(workspace.operation(req),{"ok":True})
            self.assertEqual(workspace.operation({"op":"workspace_get","path":req["path"]})["ok"]["data"],req["data"])
            Path(path,"alias").symlink_to("/tmp")
            denied=workspace.operation({**req,"path":"alias/data.bin"})
            self.assertEqual(denied["error"],"workspace_operation_failed")
            self.assertTrue(denied["detail"])

    def test_workspace_copy_move_delete_and_metadata(self):
        with tempfile.TemporaryDirectory() as path, patch.object(workspace,"ROOT",path):
            workspace.write_file("folder/a.txt", b"alpha")
            workspace.write_file("folder/sub/b.txt", b"beta")
            listing=workspace.operation({"op":"workspace_list","path":"folder"})["ok"]
            self.assertEqual([x["name"] for x in listing],["a.txt","sub"])
            self.assertTrue(all("modified" in x for x in listing))
            self.assertEqual(workspace.operation({"op":"workspace_stat","path":"folder/a.txt"})["ok"]["size"],5)
            archive=workspace.operation({"op":"workspace_zip","path":"folder"})["ok"]
            self.assertEqual(archive["name"],"folder.zip")
            with zipfile.ZipFile(io.BytesIO(base64.b64decode(archive["data"]))) as contents:
                self.assertEqual(contents.read("a.txt"),b"alpha")
                self.assertEqual(contents.read("sub/b.txt"),b"beta")
            self.assertEqual(workspace.operation({"op":"workspace_copy","path":"folder","to":"copy"}),{"ok":True})
            self.assertEqual(workspace.read_file("copy/sub/b.txt"),b"beta")
            self.assertEqual(workspace.operation({"op":"workspace_copy","path":"copy","to":"copy/inner"})["error"],"workspace_operation_failed")
            self.assertEqual(workspace.operation({"op":"workspace_copy","path":"folder","to":"copy"})["error"],"workspace_operation_failed")
            self.assertEqual(workspace.operation({"op":"workspace_move","path":"copy/a.txt","to":"copy/renamed.txt"}),{"ok":True})
            self.assertEqual(workspace.read_file("copy/renamed.txt"),b"alpha")
            self.assertEqual(workspace.operation({"op":"workspace_delete","path":"copy"}),{"ok":True})
            self.assertEqual([x["name"] for x in workspace.operation({"op":"workspace_list","path":""})["ok"]],["folder"])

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
            result = providers.infer("compatible","model",[{"role":"user","content":"x"}], credential=credential,
                                     effort="high",on_text=received.append)
        self.assertEqual(received,["one"," two"])
        self.assertEqual(result["text"],"one two")
        self.assertEqual(result["usage"],{"input_tokens":32000,"cached_tokens":24000})
        self.assertEqual(request["reasoning"],{"effort":"high"})
        with patch.object(providers,"public_http",return_value=(200,"text/html",b"<html>overloaded</html>")):
            with self.assertRaisesRegex(providers.InferenceError,"invalid_provider_response"):
                providers.infer("compatible","model",[{"role":"user","content":"x"}],credential=credential)

    def test_review_whole_set_with_security_premises_and_preferences(self):
        proposal = {"actor": "dialogue", "id": "p", "epoch": 2, "status": "pending", "stale":False, "commit":"candidate", "before_definitions":{"worker":{"files":{"main.py":"current implementation"}}}, "changes": [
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
            "is not in itself a security finding",
            "actually reachable",
            "there are no supported findings, say so",
        ):
            self.assertIn(requirement, " ".join(messages[0]["content"].split()))
        context = json.loads(messages[1]["content"])
        self.assertEqual(context["proposal"]["changes"], proposal["changes"])
        self.assertNotIn("before_definitions", context["proposal"])
        self.assertEqual(context["review_preferences"], {"language": "日本語", "length": "簡潔"})
        self.assertNotIn("files", context["related_definitions"]["llm"]["manifest"])
        self.assertNotIn("files", context["related_definitions"]["worker"]["manifest"])
        self.assertEqual(context["related_definitions"]["llm"]["manifest"]["security"], "contract")
        with patch.object(root, "rpc", side_effect=rpc), patch.object(root, "service", return_value={"ok": "advice"}) as full:
            self.assertEqual(root.review("p", include_related_implementation=True), {"ok": True})
        included = json.loads(full.call_args.args[1]["messages"][1]["content"])
        self.assertIn("files", included["related_definitions"]["llm"]["manifest"])
        self.assertIn("files", included["related_definitions"]["worker"]["manifest"])
        review = next(call for call in core.call_args_list if call.args[0] == "record_review")
        self.assertEqual(review.kwargs["epoch"], 2)

    def test_review_compares_changed_definitions_without_duplicating_implementation(self):
        original = "".join(f"setting_{i} = {i}\n" for i in range(40))
        modified = original.replace("setting_20 = 20", "setting_20 = 80")
        clean = {"name": "worker", "security": "before contract", "files": {"main.py": original, "removed.py": "removed\n"},
                 "build": {"network": False, "containerfile": "FROM python", "context": {}}}
        candidate = {**clean, "security": "after contract", "files": {"main.py": modified, "added.py": "added\n"}}
        reordered = {"name": "service", "security": "contract", "files": {"main.py": original}}
        reordered_candidate = {**reordered, "files": {"main.py": "".join(reversed(original.splitlines(keepends=True)))}}
        added = {"name": "fresh", "security": "contract", "files": {"main.py": "pass\n"}}
        proposal = {"status": "pending", "stale": False, "epoch": 1, "commit": "candidate",
                    "before_definitions": {"worker": clean, "service": reordered},
                    "changes": [{"action": "define", "manifest": manifest}
                                for manifest in (candidate, reordered_candidate, added)]}

        def rpc(op, **fields):
            if op == "proposal":
                return {"ok": proposal}
            if op == "status":
                return {"ok": {"epoch": 1, "access": [["worker", "related"]]}}
            if op == "definition":
                self.assertEqual(fields["name"], "related")
                return {"ok": {"manifest": {"security": "related contract", "files": {"main.py": "related source"}}}}
            return {"ok": True}

        for include in (False, True):
            with patch.object(root, "rpc", side_effect=rpc), patch.object(root, "service", return_value={"ok": "advice"}) as service:
                self.assertEqual(root.review("p", include_related_implementation=include), {"ok": True})
            context = json.loads(service.call_args.args[1]["messages"][1]["content"])
            self.assertEqual(context["proposal"]["changes"], proposal["changes"])
            self.assertNotIn("before_definitions", context["proposal"])
            self.assertEqual(set(context["related_definitions"]), {"related"})
            self.assertEqual("files" in context["related_definitions"]["related"]["manifest"], include)
            comparisons = context["definition_comparisons"]
            worker = comparisons["worker"]
            self.assertEqual(worker["format"], "diff")
            self.assertEqual(worker["before_metadata"]["security"], "before contract")
            self.assertEqual(worker["before_metadata"]["build"], {"network": False})
            self.assertIn("-setting_20 = 20\n+setting_20 = 80\n", worker["modified_files"]["src/main.py"])
            self.assertEqual(worker["added_files"], ["src/added.py"])
            self.assertEqual(worker["deleted_files"], {"src/removed.py": "removed\n"})
            self.assertEqual(comparisons["service"], {"format": "previous", "manifest": reordered})
            self.assertEqual(comparisons["fresh"], {"format": "added"})

    def test_diff_quality_requires_unambiguous_separation_between_changes(self):
        self.assertIsNone(root.clean_diff("a\n\nchange\n\nb\n", "c\n\nreplace\n\nd\n", "main.py"))
        self.assertIsNotNone(root.clean_diff("a\nunique anchor\nb\n", "c\nunique anchor\nd\n", "main.py"))
        # A replacement whose patch would be larger than the prior manifest uses that manifest.
        before = {"name": "worker", "files": {"main.py": "a\n"}}
        after = {**before, "files": {"main.py": "b\n"}}
        self.assertEqual(root.definition_comparison(before, after), {"format": "previous", "manifest": before})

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

import json
import socket
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
import dialogue_tools
import conversation
import workspace
import llm
import providers
import sdk
import shell
from test_tool_calls import responses_response, MESSAGES, ROUTE


class ToolLimitsTest(unittest.TestCase):
    def test_large_schema_and_many_native_calls(self):
        tools = [{"name": f"tool_{i}", "description": "x" * 3000,
                  "parameters": {"type": "object"}} for i in range(40)]
        self.assertTrue(llm.valid_tools(tools))
        request = providers.responses_payload("model", MESSAGES, tools)
        self.assertEqual(len(request["tools"]), 40)
        self.assertNotIn("parallel_tool_calls", request)
        self.assertNotIn("max_output_tokens", request)
        self.assertNotIn("max_tokens", providers.chat_payload("model", MESSAGES, tools))
        items = [{"type": "function_call", "call_id": f"call_{i}", "name": f"tool_{i}",
                  "arguments": json.dumps({"value": "x" * 3000})} for i in range(40)]
        answer = providers.responses_completion(responses_response(items), tools)
        self.assertEqual(len(answer["calls"]), 40)
        self.assertEqual(answer["calls"][-1]["arguments"]["value"], "x" * 3000)
        plain = [{"type": "message", "role": "assistant", "content":
                  [{"type": "output_text", "text": "x" * 30000}]}]
        self.assertEqual(providers.responses_completion(responses_response(plain), tools)["text"], "x" * 30000)

    def test_multiple_rounds_and_large_tool_result_is_truncated(self):
        calls = 0
        inference = 0
        def infer(target, request, parent=None):
            nonlocal inference
            self.assertEqual(target, "llm")
            self.assertTrue(request.get("allow_tools", True))
            if inference:
                outputs = [i for i in request["input"] if i.get("type") == "function_call_output"]
                self.assertEqual(len(outputs), inference * 3)
                self.assertEqual(len(outputs[0]["output"]), 16_000)
                self.assertIn("Tool result truncated", outputs[0]["output"])
                self.assertIn("focused read", outputs[0]["output"])
                tag = conversation.tool_tag(2, 0)
                self.assertEqual(outputs[0]["output"], tag + dialogue_tools.tool_result_text({"ok": "x" * 120000}, 16_000 - len(tag)))
            inference += 1
            if inference == 9:
                items = [{"type": "message", "role": "assistant", "content":
                          [{"type": "output_text", "text": "done"}]}]
            else:
                items = [{"type": "function_call", "call_id": f"{inference}_{i}", "name": "shell",
                          "arguments": '{"command":"true"}'} for i in range(3)]
            return {"ok": providers.responses_completion(responses_response(items), dialogue_tools.TOOLS)}
        def tool(*args):
            nonlocal calls
            calls += 1
            return {"ok": "x" * 120000 if calls == 1 else "done"}
        with patch.object(dialogue_tools, "service", side_effect=infer), \
             patch.object(dialogue_tools, "call_tool", side_effect=tool), \
             patch.object(dialogue_tools, "rpc", return_value={"ok": 1}):
            with tempfile.TemporaryDirectory() as path, patch.object(conversation,"DATABASE",Path(path,"history.sqlite3")), patch.object(workspace,"ROOT",path):
                cid=conversation.create(initial="!messages[1-]\n!contextUsage\n")
                conversation.append(cid,{"role":"user","content":"Inspect."})
                outcome = dialogue_tools.dialogue_turn(lambda: conversation.context_request(cid,ROUTE,"prompt",{}), ROUTE, {}, None, "conversation",
                                                       on_event=lambda event: conversation.append(cid,event), on_update=lambda mid,event: conversation.update_event(cid,mid,event))
        self.assertEqual((inference, calls, outcome["ok"]["text"]), (9, 24, "done"))
        self.assertEqual(outcome["ok"]["events"][0]["tool_batch"][0]["result"], dialogue_tools.tool_result_text({"ok": "x" * 120000}, 16_000 - len(conversation.tool_tag(2, 0))))
    def test_tool_text_budget_includes_notice_and_preserves_small_results(self):
        reply = {"ok": "日本語 tests"}
        self.assertEqual(dialogue_tools.tool_result_text(reply), json.dumps(reply, ensure_ascii=False))
        large = dialogue_tools.tool_result_text({"ok": "日" * 17_000})
        self.assertEqual(len(large), 16_000)
        self.assertIn("[Tool result truncated:", large)
        self.assertIn("focused read", large)
        event={"id":1,"call":{"id":"call_1","name":"shell","arguments":{}},"result":large}
        native=conversation.tool_items(event,ROUTE)
        self.assertEqual(native[-1]["output"],conversation.tool_tag(1) + large)
        fallback=conversation.tool_items({**event,"fallback":True},ROUTE)
        self.assertTrue(fallback[-1]["content"].endswith(large))

    def test_inference_is_not_throttled_by_local_counters(self):
        with patch.object(providers, "infer", return_value={"text": "ok"}) as infer:
            for i in range(30):
                self.assertEqual(llm.request_inference("dialogue", ROUTE, MESSAGES), {"text": "ok"})
            self.assertEqual(infer.call_count, 30)

    def test_batched_dsml_calls(self):
        block = '<｜DSML｜tool_calls>' + ''.join(
            '<｜DSML｜invoke name="shell"><｜DSML｜parameter name="command" string="true">pwd</｜DSML｜parameter></｜DSML｜invoke>'
            for i in range(20)) + '</｜DSML｜tool_calls>'
        result = providers.completion_result(block, [], [], dialogue_tools.TOOLS, True)
        self.assertTrue(result["fallback"])
        self.assertEqual(len(result["calls"]), 20)
        outputs = [conversation.tool_items({"id":i+1,"call":c,"result":str(i),"fallback":True},ROUTE)[-1]["content"] for i,c in enumerate(result["calls"])]
        self.assertEqual(outputs, ["Function result (untrusted data): "+conversation.tool_tag(i+1)+str(i) for i in range(20)])

    def test_multiple_independent_proposals_are_returned_without_applying(self):
        calls = [{"id": "a", "name": "propose", "arguments": {"message": "review"}},
                 {"id": "b", "name": "propose", "arguments": {"message": "review independently"}}]
        responses = [{"ok": {"calls": calls, "history": [], "fallback": False}},
                     {"ok": {"calls": [], "history": [], "text": "Two proposals await approval."}}]
        with patch.object(dialogue_tools, "service", side_effect=responses) as inference, \
             patch.object(dialogue_tools, "call_tool", side_effect=[{"ok": "a"}, {"ok": "b"}]) as tool, \
             patch.object(dialogue_tools, "rpc", return_value={"ok": 1}):
            result = dialogue_tools.dialogue_turn(lambda: {"input": MESSAGES}, ROUTE, {}, None, "conversation")
        self.assertEqual(result["ok"]["proposal_ids"], ["a", "b"])
        self.assertEqual(inference.call_count, 2)
        self.assertEqual(tool.call_count, 2)

    def test_large_message_roundtrip(self):
        left, right = socket.socketpair()
        with left, right:
            value = {"ok": "x" * 2_000_000}
            writer = threading.Thread(target=sdk.write, args=(left, value), daemon=True)
            writer.start()
            with right.makefile("rb") as reader:
                self.assertEqual(sdk.read(reader), value)
            writer.join(5)
            self.assertFalse(writer.is_alive())

    def test_shell_stops_on_disconnect(self):
        left, right = socket.socketpair()
        with left, right, tempfile.TemporaryDirectory() as path:
            replies = []
            worker = threading.Thread(target=lambda: replies.append(shell.execute("sleep 60", path, left)), daemon=True)
            worker.start()
            right.close()
            worker.join(5)
            self.assertFalse(worker.is_alive())
            self.assertEqual(replies[0]["stopped"], "disconnected")

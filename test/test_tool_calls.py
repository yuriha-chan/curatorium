import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
import llm
import providers
from dialogue_tools import TOOLS
import conversation
import workspace
import tempfile
from unittest.mock import patch


MESSAGES = [{"role": "system", "content": "Use tools."}, {"role": "user", "content": "Inspect."}]
ROUTE = {"provider": "opencode-go", "model": "deepseek-flash"}


def chat_response(message, finish="stop"):
    return json.dumps({"choices": [{"message": {"role": "assistant", **message}, "finish_reason": finish}]}).encode()


def responses_response(items):
    return ("event: response.completed\ndata: " + json.dumps({
        "type": "response.completed", "response": {"status": "completed", "output": items}}) + "\n\n").encode()


class NativeToolsTest(unittest.TestCase):
    def setUp(self):
        llm.MODEL_ROUTES.clear()

    def tearDown(self):
        llm.MODEL_ROUTES.clear()

    def test_native_chat_call_and_reasoning_roundtrip(self):
        request = providers.chat_payload("deepseek-flash", MESSAGES, TOOLS)
        self.assertEqual(request["tools"][0], {"type": "function", "function": TOOLS[0]})
        self.assertEqual(request["tool_choice"], "auto")
        raw = chat_response({
            "content": None, "reasoning_content": "retained reasoning",
            "tool_calls": [
                {"id": "call_a", "type": "function", "function": {"name": "shell", "arguments": '{"command":"pwd"}'}},
                {"id": "call_b", "type": "function", "function": {"name": "definition", "arguments": '{"name":"dialogue"}'}}
            ]}, "tool_calls")
        outcome = providers.chat_completion(raw, TOOLS)
        calls = outcome["calls"]
        self.assertEqual(calls, [
            {"id": "call_a", "name": "shell", "arguments": {"command": "pwd"}},
            {"id": "call_b", "name": "definition", "arguments": {"name": "dialogue"}}])
        results = [{"id": "call_b", "output": '{"ok":{}}'}, {"id": "call_a", "output": '{"ok":"pwd"}'}]
        by_id = {r["id"]: r["output"] for r in results}
        outputs = [{"role": "tool", "tool_call_id": c["id"], "content": by_id[c["id"]]} for c in calls]
        self.assertTrue(llm.valid_chat_input(MESSAGES + outcome["history"] + outputs))
        follow = providers.chat_payload("deepseek-flash", MESSAGES + outcome["history"] + outputs, TOOLS, False)
        self.assertEqual(follow["tool_choice"], "none")
        self.assertEqual(follow["messages"][2]["reasoning_content"], "retained reasoning")
        self.assertEqual(follow["messages"][2]["tool_calls"][1]["id"], "call_b")
        self.assertNotIn("tools", providers.chat_payload("deepseek-flash", MESSAGES))

    def test_native_responses_call_and_encrypted_reasoning_roundtrip(self):
        request = providers.responses_payload("model", MESSAGES, TOOLS)
        self.assertEqual(request["input"][0], {"role": "developer", "content": "Use tools."})
        self.assertEqual(request["tools"][0], {"type": "function", **TOOLS[0], "strict": False})
        self.assertEqual((request["store"], request["stream"]), (False, True))
        self.assertNotIn("parallel_tool_calls", request)
        self.assertEqual(request["include"], ["reasoning.encrypted_content"])
        items = [
            {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "encrypted"},
            {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "shell",
             "arguments": '{"command":"pwd"}', "status": "completed"}
        ]
        outcome = providers.responses_completion(responses_response(items), TOOLS)
        self.assertEqual(outcome["history"], items)
        self.assertEqual(outcome["calls"], [{"id": "call_1", "name": "shell", "arguments": {"command": "pwd"}}])
        output = [conversation.tool_items({"id":1,"call":{"id":"call_1","name":"shell","arguments":{}},"result":'{"ok":true}',"model":{"provider":None,"model":None,"context":None}}, {})[-1]]
        self.assertEqual(output, [{"type": "function_call_output", "call_id": "call_1", "output": '[message 1]\n{"ok":true}'}])
        follow = providers.responses_payload("model", MESSAGES + outcome["history"] + output, TOOLS, False)
        self.assertEqual(follow["input"][2:4], items)
        self.assertEqual(follow["input"][-1], output[0])
        self.assertEqual(follow["tool_choice"], "none")
        self.assertNotIn("tools", providers.responses_payload("model", MESSAGES))
        final = providers.responses_completion(responses_response([
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "完了"}]}
        ]), TOOLS)
        self.assertEqual(final["text"], "完了")

    def test_dsml_only_when_native_call_absent(self):
        for tag in ("function_calls", "tool_calls", "calls"):
            body = f'''<｜DSML｜{tag}>
<｜DSML｜ invoke name="service">
<｜DSML｜ parameter name="to" string="true">memory</｜DSML｜ parameter>
<｜DSML｜ parameter name="request" string="false">{{"op":"search","query":"日本語"}}</｜DSML｜ parameter>
</｜DSML｜ invoke>
</｜DSML｜{tag}>'''
            outcome = providers.chat_completion(chat_response({"content": body, "reasoning_content": "r"}, "tool_calls"), TOOLS)
            call = outcome["calls"][0]
            self.assertTrue(outcome["fallback"])
            self.assertEqual(outcome["text"], "")
            self.assertEqual(call["name"], "service")
            self.assertEqual(call["arguments"], {"to": "memory", "request": {"op": "search", "query": "日本語"}})
            self.assertEqual(outcome["history"][0]["content"], body)
            self.assertEqual(outcome["history"][0]["reasoning_content"], "r")
            outputs = conversation.tool_items({"id":1,"call":call,"result":'{"ok":[]}',"fallback":True}, {})
            self.assertEqual(outputs[0]["role"], "assistant")
            self.assertIn("[message 1]", outputs[-1]["content"])
            # A native call takes precedence over any leaked textual DSML.
            native = providers.chat_completion(chat_response({
                "content": body, "tool_calls": [{"id": "real", "type": "function",
                    "function": {"name": "shell", "arguments": '{"command":"pwd"}'}}]}, "tool_calls"), TOOLS)
            self.assertFalse(native["fallback"])
            self.assertEqual(native["calls"][0]["id"], "real")
        with self.assertRaisesRegex(providers.ToolCallError, "invalid_tool_call"):
            providers.chat_completion(chat_response({"content": "<｜DSML｜tool_calls>"}), TOOLS)
        plain = '{"tool":"shell","arguments":{"command":"pwd"}}'
        outcome = providers.chat_completion(chat_response({"content": plain}), TOOLS)
        self.assertEqual((outcome["text"], outcome["calls"]), (plain, []))

    def test_context_continues_across_models_without_foreign_reasoning(self):
        route = llm.route_reference({"provider": "opencode-go", "model": "model-a"})
        other = llm.route_reference({"provider": "chatgpt", "model": "model-b"})
        with tempfile.TemporaryDirectory() as path, patch.object(conversation,"DATABASE",Path(path,"history.sqlite3")), patch.object(workspace,"ROOT",path):
            cid=conversation.create(initial="!messages[1-]\n!contextUsage\n")
            conversation.append(cid, {"role":"user","content":"Inspect."})
            reasoning={"type":"reasoning","id":"rs_1","summary":[],"encrypted_content":"private-reasoning"}
            conversation.append(cid, {"call":{"id":"call_a","name":"shell","arguments":{"command":"pwd"}},"result":"ok","reasoning":[reasoning],"model":{k:route.get(k) for k in ("provider","model","context")}})
            same=conversation.context_request(cid,route,"prompt",{})["input"]
            self.assertIn(reasoning,same)
            self.assertTrue(llm.valid_responses_input(same))
            switched=conversation.context_request(cid,other,"prompt",{})["input"]
            self.assertNotIn("private-reasoning",json.dumps(switched))
            self.assertTrue(llm.valid_responses_input(switched))
            self.assertIn("Inspect.",json.dumps(switched))
            workspace.write_file(conversation.context_path(cid),b"!messages[2-]\n")
            self.assertNotIn("Inspect.",json.dumps(conversation.context_request(cid,other,"prompt",{})["input"]))

    def test_model_route_change_and_context_retention(self):
        route = llm.route_reference({"provider": "opencode-go", "model": "a"})
        other = llm.route_reference({"provider": "opencode-go", "model": "b"})
        self.assertNotEqual(route["context"], other["context"])
        self.assertEqual(llm.route_reference({"provider": "opencode-go", "model": "a"}), route)
        llm.invalidate_routes("opencode-go")
        with self.assertRaisesRegex(providers.InferenceError, "model_route_changed"):
            llm.pinned_route(route)
        replacement = llm.route_reference({"provider": "opencode-go", "model": "a"})
        self.assertNotEqual(route["context"], replacement["context"])
        with tempfile.TemporaryDirectory() as path, patch.object(conversation,"DATABASE",Path(path,"history.sqlite3")), patch.object(workspace,"ROOT",path):
            cid=conversation.create(initial="!messages[1-]\n!contextUsage\n")
            for n in range(26):
                conversation.append(cid,{"role":"user","content":f"Request {n}"})
            self.assertEqual(len(conversation.history(cid)),26)
            self.assertIn("Request 25",json.dumps(conversation.context_request(cid,replacement,"prompt",{})["input"]))

    def test_protocol_routing_and_stateless_contract(self):
        go = providers.GO + "/openai/v1/chat/completions"
        self.assertEqual(providers.endpoint_for(go, "responses"), providers.GO + "/openai/v1/responses")
        self.assertEqual(providers.endpoint_for(go, "chat_completions"), go)
        self.assertEqual(providers.endpoint_for("https://example.com/v1/responses", "chat_completions"),
                         "https://example.com/v1/chat/completions")
        self.assertTrue(llm.valid_responses_input(MESSAGES))
        self.assertTrue(llm.valid_chat_input(MESSAGES))
        self.assertEqual(llm.handle("task", {"op": "resolve_model", "selection": {"provider": "opencode-go", "model": "a"}}),
                         {"error": "denied"})
        self.assertEqual(llm.handle("task", {"op": "responses", "input": MESSAGES, "route": {}}),
                         {"error": "denied"})
        self.assertEqual(llm.handle("dialogue", {"op": "responses", "input": [{"type": "unknown"}]}),
                         {"error": "invalid_messages"})
        with self.assertRaisesRegex(providers.InferenceError, "protocol_not_supported"):
            providers.infer("chatgpt", "model", "root", MESSAGES, protocol="chat_completions")

    def test_reject_incomplete_or_disabled_native_calls(self):
        call = {"id": "call_a", "type": "function", "function": {"name": "shell", "arguments": '{"command":"pwd"}'}}
        raw = chat_response({"content": None, "tool_calls": [call]}, "tool_calls")
        with self.assertRaisesRegex(providers.ToolCallError, "unexpected_tool_call"):
            providers.chat_completion(raw, TOOLS, False)
        invalid = {**call, "function": {"name": "shell", "arguments": '{"command":NaN}'}}
        with self.assertRaisesRegex(providers.ToolCallError, "invalid_tool_call"):
            providers.chat_completion(chat_response({"content": None, "tool_calls": [invalid]}, "tool_calls"), TOOLS)
        with self.assertRaisesRegex(providers.ToolCallError, "unexpected_tool_call"):
            providers.chat_completion(raw)
        with self.assertRaisesRegex(providers.InferenceError, "incomplete_completion"):
            providers.chat_completion(chat_response({"content": "partial"}, "length"), TOOLS)
        self.assertEqual(llm.handle("dialogue", {"op": "complete", "messages": MESSAGES, "tools": TOOLS}),
                         {"error": "invalid_messages"})

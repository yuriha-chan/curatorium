import json
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
import llm
import providers
from dialogue_tools import TOOLS


MESSAGES = [{"role": "system", "content": "Use tools."}, {"role": "user", "content": "Inspect."}]
ROUTE = {"provider": "opencode-go", "model": "deepseek-flash"}


def chat_response(message, finish="stop"):
    return json.dumps({"choices": [{"message": {"role": "assistant", **message}, "finish_reason": finish}]}).encode()


def responses_response(items):
    return ("event: response.completed\ndata: " + json.dumps({
        "type": "response.completed", "response": {"status": "completed", "output": items}}) + "\n\n").encode()


class NativeToolsTest(unittest.TestCase):
    def setUp(self):
        llm.TURNS.clear()

    def tearDown(self):
        llm.TURNS.clear()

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
        self.assertTrue(llm.valid_results(calls, results))
        self.assertFalse(llm.valid_results(calls, results[:1]))
        outputs = providers.tool_outputs("opencode-go", calls, results, False)
        self.assertEqual(outputs, [
            {"role": "tool", "tool_call_id": "call_a", "content": '{"ok":"pwd"}'},
            {"role": "tool", "tool_call_id": "call_b", "content": '{"ok":{}}'}])
        follow = providers.chat_payload("deepseek-flash", MESSAGES + outcome["history"] + outputs, TOOLS, False)
        self.assertEqual(follow["tool_choice"], "none")
        self.assertEqual(follow["messages"][2]["reasoning_content"], "retained reasoning")
        self.assertEqual(follow["messages"][2]["tool_calls"][1]["id"], "call_b")
        self.assertNotIn("tools", providers.chat_payload("deepseek-flash", MESSAGES))

    def test_native_responses_call_and_encrypted_reasoning_roundtrip(self):
        request = providers.responses_payload("model", MESSAGES, TOOLS)
        self.assertEqual(request["input"][0], {"role": "developer", "content": "Use tools."})
        self.assertEqual(request["tools"][0], {"type": "function", **TOOLS[0], "strict": False})
        self.assertEqual((request["store"], request["stream"], request["parallel_tool_calls"]), (False, True, False))
        self.assertEqual(request["include"], ["reasoning.encrypted_content"])
        items = [
            {"type": "reasoning", "id": "rs_1", "summary": [], "encrypted_content": "encrypted"},
            {"type": "function_call", "id": "fc_1", "call_id": "call_1", "name": "shell",
             "arguments": '{"command":"pwd"}', "status": "completed"}
        ]
        outcome = providers.responses_completion(responses_response(items), TOOLS)
        self.assertEqual(outcome["history"], items)
        self.assertEqual(outcome["calls"], [{"id": "call_1", "name": "shell", "arguments": {"command": "pwd"}}])
        output = providers.tool_outputs("chatgpt", outcome["calls"], [{"id": "call_1", "output": '{"ok":true}'}], False)
        self.assertEqual(output, [{"type": "function_call_output", "call_id": "call_1", "output": '{"ok":true}'}])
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
            outputs = providers.tool_outputs("opencode-go", [call], [{"id": call["id"], "output": '{"ok":[]}'}], True)
            self.assertEqual(outputs[0]["role"], "user")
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

    def test_source_and_scope_bound_context_survives_user_turns(self):
        state, previous = llm.begin_turn("dialogue", "scope-a", None, ROUTE, MESSAGES, TOOLS)
        first = providers.chat_completion(chat_response({"content": None, "reasoning_content": "r1",
            "tool_calls": [{"type": "function", "id": "call_a",
                           "function": {"name": "shell", "arguments": '{"command":"pwd"}'}}]}, "tool_calls"), TOOLS)
        pending = llm.publish_turn(state, first, previous)["ok"]
        turn = pending["turn"]
        self.assertEqual(set(pending), {"turn", "calls"})
        self.assertNotIn("r1", json.dumps(pending))
        self.assertEqual(llm.handle("other", {"op": "cancel_tools", "turn": turn}), {"error": "tool_turn_unavailable"})
        self.assertEqual(llm.handle("dialogue", {"op": "tool_results", "turn": turn, "results": [], "allow_tools": True}),
                         {"error": "invalid_tool_results"})
        # Exercise the production transcript assembly and publication using actual API-shaped responses.
        state = llm.TURNS.pop(turn)
        state["history"] += providers.tool_outputs("opencode-go", state["calls"],
            [{"id": "call_a", "output": '{"ok":"/data"}'}], False)
        state["steps"] += 1
        final = llm.publish_turn(state, providers.chat_completion(
            chat_response({"content": "Done", "reasoning_content": "r2"}), TOOLS))["ok"]
        self.assertEqual(set(final), {"text", "conversation"})
        conversation = final["conversation"]
        latest = MESSAGES + [{"role": "assistant", "content": "Done"}, {"role": "user", "content": "Next"}]
        other, previous = llm.begin_turn("dialogue", "scope-b", conversation, ROUTE, latest, TOOLS)
        self.assertIsNone(previous)
        self.assertNotIn("r1", json.dumps(other["history"]))
        self.assertIn(conversation, llm.TURNS)
        resumed, previous = llm.begin_turn("dialogue", "scope-a", conversation, ROUTE, latest, TOOLS)
        self.assertEqual(previous, conversation)
        self.assertIn(conversation, llm.TURNS)
        self.assertEqual(resumed["history"][2]["reasoning_content"], "r1")
        self.assertEqual(resumed["history"][3]["tool_call_id"], "call_a")
        self.assertEqual(resumed["history"][4]["reasoning_content"], "r2")
        self.assertEqual(resumed["history"][-1], latest[-1])
        llm.publish_turn(resumed, providers.chat_completion(
            chat_response({"content": "Next answer", "reasoning_content": "r3"}), TOOLS), previous)
        self.assertNotIn(conversation, llm.TURNS)
        with self.assertRaisesRegex(providers.InferenceError, "conversation_unavailable"):
            llm.begin_turn("dialogue", "scope-a", conversation, ROUTE, MESSAGES, TOOLS)
        # Without native history the visible transcript is context rather than synthetic assistant items.
        recovered, previous = llm.begin_turn("dialogue", "scope-a", None, ROUTE, latest, TOOLS)
        self.assertIsNone(previous)
        self.assertFalse(any(m.get("role") == "assistant" for m in recovered["history"]))
        self.assertIn("Done", recovered["history"][-1]["content"])

    def test_conversations_retain_full_native_history(self):
        outcome = providers.chat_completion(
            chat_response({"content": "Done", "reasoning_content": "r" * 50_000}), TOOLS)
        state, previous = llm.begin_turn("dialogue", "scope-a", None, ROUTE, MESSAGES, TOOLS)
        conversation = llm.publish_turn(state, outcome, previous)["ok"]["conversation"]
        for index in range(20):
            state, previous = llm.begin_turn("dialogue", f"scope-{index}", None, ROUTE, MESSAGES, TOOLS)
            llm.publish_turn(state, outcome, previous)
        for index in range(12):
            state, previous = llm.begin_turn("dialogue", "scope-a", conversation, ROUTE, MESSAGES, TOOLS)
            self.assertEqual(previous, conversation)
            conversation = llm.publish_turn(state, outcome, previous)["ok"]["conversation"]
        history = llm.TURNS[conversation]["history"]
        self.assertEqual(len(llm.TURNS), 21)
        self.assertEqual(sum(m.get("role") == "assistant" for m in history), 13)
        self.assertEqual(history[2]["reasoning_content"], "r" * 50_000)
        self.assertGreater(len(json.dumps(history)), 500_000)

    def test_reject_incomplete_or_disabled_native_calls(self):
        call = {"id": "call_a", "type": "function", "function": {"name": "shell", "arguments": '{"command":"pwd"}'}}
        raw = chat_response({"content": None, "tool_calls": [call]}, "tool_calls")
        with self.assertRaisesRegex(providers.ToolCallError, "tool_limit"):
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

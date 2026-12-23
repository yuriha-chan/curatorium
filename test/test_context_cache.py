import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
import conversation
import dialogue_tools
import llm
import providers
import workspace
from model_capabilities import capabilities


class ContextCacheTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        for obj, key, value in ((workspace, "ROOT", temporary.name),
                                (conversation, "DATABASE", Path(temporary.name, "history.sqlite3"))):
            patcher = patch.object(obj, key, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.route = llm.route_reference({"provider": "chatgpt", "model": "gpt-6.2"})
        self.cid = conversation.create(initial="system:@/shared/context/common/AGENTS.md\n@/shared/progress.md\n!messages[1-]\nsystem:!runningSubagents\nsystem:!contextUsage\n")
        workspace.write_file("context/common/AGENTS.md", b"Stable instructions.")
        workspace.write_file("progress.md", b"Project data.")
        conversation.append(self.cid, {"role": "user", "content": "Inspect."})
        self.tools = dialogue_tools.tools_for({}, ())
        self.nudge = "Subagents: 2r"

    def inputs(self, route=None):
        return conversation.context_request(self.cid, route or self.route, "Agent prompt", {}, lambda: self.nudge,
                                            tools=self.tools, effort="high")

    def test_model_roles_and_turn_scoped_instructions(self):
        self.assertEqual(capabilities("chatgpt", "responses", "gpt-6.2-sol"), {
            "reasoningValidatesPrefix": True, "systemRole": "developer", "systemInstructionsAfterContext": True})
        self.assertTrue(capabilities("opencode-go", "responses", "gpt-6.3-astra")["systemInstructionsAfterContext"])
        self.assertFalse(capabilities("chatgpt", "responses", "gpt-6.1")["reasoningValidatesPrefix"])
        self.assertEqual(capabilities("opencode-go", "chat_completions", "deepseek-v4.1-flash")["systemRole"], "system")
        self.assertIsNone(capabilities("opencode-go", "responses", "deepseek-v4.1-flash")["reasoningValidatesPrefix"])
        original = self.inputs()
        conversation.usage(self.cid, {"input_tokens": 32000, "cached_tokens": 24000})
        self.nudge = "Subagents: 3w"
        updated = self.inputs()
        self.assertEqual(original["input"], updated["input"])
        self.assertNotEqual(original["instructions"], updated["instructions"])
        body = providers.responses_payload(self.route["model"], updated["input"], provider="chatgpt", instructions=updated["instructions"])
        self.assertEqual(body["input"][2], {"role": "developer", "content": "Stable instructions."})
        self.assertEqual(body["input"][3]["role"], "user")
        self.assertIn("3w", body["instructions"])
        previous = llm.route_reference({"provider": "chatgpt", "model": "gpt-6.1"})
        older = self.inputs(previous)
        self.assertNotIn("instructions", older)
        self.assertEqual(older["input"][-1]["role"], "system")
        self.assertEqual(providers.chat_payload("deepseek-flash", [{"role":"system", "content":"x"}], provider="opencode-go")["messages"][0]["role"], "system")

    def test_llm_uses_attested_api_capabilities_for_instructions(self):
        configured = {"provider": "chatgpt", "model": "gpt-6.2"}
        request = {"op": "responses", "route": self.route, "input": [{"role": "system", "content": "persistent"}],
                   "instructions": "dynamic"}
        with patch.object(llm, "configured_route", return_value=configured), patch.object(llm, "request_inference", return_value={"text": "ok"}) as infer:
            self.assertEqual(llm.handle("agent/a", request), {"ok": {"text": "ok"}})
            self.assertEqual(infer.call_args.kwargs["instructions"], "dynamic")
            # Supplied metadata cannot override the model database.
            previous = llm.route_reference({"provider":"chatgpt", "model":"gpt-6.1"})
            previous["capabilities"] = self.route["capabilities"]
            with patch.object(llm, "configured_route", return_value={"provider":"chatgpt","model":"gpt-6.1"}):
                self.assertEqual(llm.handle("agent/a", {**request, "route": previous}), {"error": "instructions_not_supported"})
            chat = llm.route_reference({"provider":"opencode-go", "model":"deepseek-v4-pro"}, "chat_completions")
            self.assertNotEqual(chat["context"], llm.route_reference({"provider":"opencode-go", "model":"deepseek-v4-pro"})["context"])
            self.assertEqual(llm.handle("agent/a", {**request, "route": chat}), {"error": "model_route_changed"})

    def test_preserve_entire_native_batch_and_normal_reasoning_across_turns(self):
        def reasoning(id):
            return {"type": "reasoning", "id": id, "summary": [], "encrypted_content": id + "-encrypted"}
        def call(id):
            return {"type": "function_call", "id": "fc_" + id, "call_id": id, "name": "shell", "arguments": '{"command":"pwd"}'}
        def message(id, text):
            return {"type":"message", "id":id, "role":"assistant", "content":[{"type":"output_text", "text":text}]}
        native = [reasoning("r1"), call("c1"), reasoning("r2"), message("m1", "Checking."), call("c2")]
        normal = [reasoning("r3"), message("m2", "Done.")]
        requests = []
        def infer(target, request, **kwargs):
            requests.append(request)
            if len(requests) == 1:
                output = native
            elif len(requests) == 2:
                output = normal
            else:
                output = [message("m3", "Done again.")]
            raw = json.dumps({"status":"completed","output":output}).encode()
            return {"ok": providers.responses_completion(raw, self.tools)}
        def turn():
            return dialogue_tools.dialogue_turn(self.inputs, self.route, {}, None, str(self.cid), effort="high",
                on_event=lambda e: conversation.append(self.cid, e),
                on_update=lambda mid,e: conversation.update_event(self.cid, mid, e),
                on_usage=lambda usage: conversation.usage(self.cid, {"input_tokens": 42, "cached_tokens": 24}))
        with patch.object(dialogue_tools, "service", side_effect=infer), patch.object(dialogue_tools, "rpc", return_value={"ok":1}), patch.object(dialogue_tools, "call_tool", return_value={"ok":"result"}):
            self.assertEqual(turn()["ok"]["text"], "Done.")
            first_input = requests[0]["input"]
            second_input = requests[1]["input"]
            self.assertEqual(second_input[:len(first_input) + len(native)], first_input + native)
            outputs = second_input[-2:]
            self.assertEqual([item["call_id"] for item in outputs], ["c1", "c2"])
            self.assertTrue(outputs[0]["output"].startswith("[message 2 / tool 1]\n"))
            self.assertEqual(requests[0]["tools"], requests[1]["tools"])
            self.assertNotEqual(requests[0]["instructions"], requests[1]["instructions"])
            conversation.append(self.cid, {"role":"user","content":"Continue."})
            self.nudge = "Subagents: 7w"
            self.assertEqual(turn()["ok"]["text"], "Done again.")
        self.assertEqual(requests[2]["input"][:len(second_input)+len(normal)], second_input + normal)
        saved = conversation.history(self.cid)
        self.assertEqual(saved[1]["native"]["items"], native)
        self.assertEqual(saved[2]["native"]["items"], normal)
        self.assertNotIn("native", conversation.portable_event(saved[2]))

        # The actual prefix changes, not merely the turn-scoped instructions.
        workspace.write_file("progress.md", b"Edited project data.")
        rebuilt = self.inputs()["input"]
        self.assertFalse(any(i.get("type") == "reasoning" for i in rebuilt))
        self.assertIn(call("c1"), rebuilt)
        self.assertEqual(conversation.history(self.cid)[2]["native"]["items"], normal)
        compatible = llm.route_reference({"provider": "chatgpt", "model": "gpt-6.1"})
        self.assertNotIn("r3-encrypted", json.dumps(self.inputs(compatible)))

    def test_old_model_replays_reasoning_when_prefix_is_rewritten_and_compaction_is_model_specific(self):
        route = llm.route_reference({"provider": "chatgpt", "model": "gpt-6.1"})
        initial = self.inputs(route)["input"]
        raw = [{"type":"reasoning","id":"r","summary":[],"encrypted_content":"cipher"},
               {"type":"message","role":"assistant","content":[{"type":"output_text","text":"Done."}]}]
        conversation.append(self.cid, {"role":"assistant","content":"Done.",
                            "native":conversation.native_output(route, raw, conversation.prefix_digest(initial, self.tools, "high"))})
        workspace.write_file("progress.md", b"Updated data.")
        self.assertIn(raw[0], self.inputs(route)["input"])
        self.assertIn("unexecuted plan", dialogue_tools.compression_instructions(self.route)["ok"]["instructions"])
        self.assertIn("does not validate", dialogue_tools.compression_instructions(route)["ok"]["instructions"])

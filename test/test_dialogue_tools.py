import base64
import subprocess
import tempfile
import json
import unittest
from unittest.mock import patch
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
from dialogue_tools import TOOLS, call_tool, dialogue_turn, tool_result_text
from llm import valid_tools
from shell import DEFAULT_TIMEOUT_SECONDS, execute, handle


class DialogueToolsTest(unittest.TestCase):
    def test_widget_spec_is_discoverable(self):
        offset = 0
        parts = []
        while offset is not None:
            spec = call_tool("widget_spec", {"offset":offset}, {}, None)
            self.assertEqual(json.loads(tool_result_text(spec)), spec)
            parts.append(spec["ok"])
            offset = spec["next_offset"]
        text = "".join(parts)
        self.assertEqual(text,(Path(__file__).resolve().parents[1]/"initial/widget_spec.md").read_text())
        self.assertIn("WASM ABI", text)
        self.assertIn("Custom RGB picker", text)
        self.assertIn("Interactive novel", text)

    def test_native_tool_schemas(self):
        self.assertTrue(valid_tools(TOOLS))
        self.assertEqual({tool["name"] for tool in TOOLS}, {"compression_instructions", "widget_spec", "shell", "definition", "propose", "proposal_review", "service", "configuration_list", "configuration_get", "remotes", "remote_fetch", "remote_files", "remote_merge_prepare", "remote_propose", "merge_proposal", "thread_comment", "pending_threads"})
        self.assertFalse(valid_tools(TOOLS + TOOLS[:1]))

    def test_remote_tools_create_git_checkout_and_submit_merge_bundle(self):
        path = "conversation/6/workspace/distribution-merge"
        merged_path = "conversation/6/workspace/merged.bundle"
        with tempfile.TemporaryDirectory() as directory, patch("workspace.ROOT", directory):
            source = Path(directory, "source")
            subprocess.run(["git", "init", "-q", "-b", "approved", source], check=True)

            def git(*args):
                return subprocess.check_output(["git", "-C", source, *args]).decode().strip()

            identity = ("-c", "user.name=Test", "-c", "user.email=test@example.com")
            git(*identity, "commit", "-qm", "Approved", "--allow-empty")
            approved = git("rev-parse", "HEAD")
            git("switch", "-qc", "distribution")
            Path(source, "definition.txt").write_text("配信", encoding="utf-8")
            git("add", "definition.txt")
            git(*identity, "commit", "-qm", "Distribution")
            remote = git("rev-parse", "HEAD")
            input_file = Path(directory, "input.bundle")
            git("bundle", "create", input_file, "approved", "distribution")
            prepared = {"approved_head": approved, "remote_commit": remote,
                        "bundle": base64.b64encode(input_file.read_bytes()).decode()}

            def shell_service(_target, request, **_options):
                return {"ok": execute(request["request"]["command"], directory)}

            with patch("dialogue_tools.rpc", side_effect=[{"ok": prepared}, {"ok": "proposal"}]) as rpc, \
                 patch("dialogue_tools.service", side_effect=shell_service):
                result = call_tool("remote_merge_prepare", {"name": "upstream", "export": path}, {}, 4)
                self.assertEqual(result, {"ok": {"path": path, "approved_head": approved, "remote_commit": remote}})
                source = Path(directory, path)
                self.assertEqual(git("rev-parse", "approved", "distribution").splitlines(), [approved, remote])
                self.assertEqual(git("show", "distribution:definition.txt"), "配信")
                git(*identity, "merge", "--no-ff", "--no-edit", "distribution")
                commit = git("rev-parse", "HEAD")
                output_file = Path(directory, merged_path)
                git("bundle", "create", output_file, "HEAD", "^" + approved, "^" + remote)
                response = call_tool("remote_propose", {"name": "upstream", "approved_head": approved,
                                     "remote_commit": remote, "merge_commit": commit, "merge_bundle_file": merged_path}, {}, 5)
                self.assertEqual(response, {"ok": "proposal"})
                rpc.assert_called_with("remote_propose", name="upstream", approved_head=approved, remote_commit=remote,
                                       merge_commit=commit, merge_bundle=base64.b64encode(output_file.read_bytes()).decode(), parent=5)

    def test_configuration_tools_read_current_snapshot(self):
        snapshot = {"epoch":3,"types":{"shell":{"kind":"service"}},
                    "subtypes":{"shell":{"workspace":{"security":"x"}}},
                    "containers":{"shell/a-1":{"type":"shell","subtype":"workspace"}},"access":[]}
        with patch("dialogue_tools.rpc", return_value={"ok":snapshot}):
            listed = call_tool("configuration_list", {}, {}, None)
            self.assertEqual(listed["ok"]["types"], ["shell"])
            self.assertEqual(listed["ok"]["subtypes"], ["shell/workspace"])
            self.assertEqual(listed["ok"]["containers"], ["shell/a-1"])
            self.assertIn("epoch", listed["ok"]["sections"])
            self.assertEqual(call_tool("configuration_get", {"kind":"container","name":"shell/a-1"}, {}, None),
                             {"ok":snapshot["containers"]["shell/a-1"]})
            self.assertEqual(call_tool("configuration_get", {"kind":"section","name":"epoch"}, {}, None), {"ok":3})
            self.assertEqual(call_tool("configuration_get", {"kind":"type","name":"missing"}, {}, None),
                             {"error":"not_found"})

    def test_shell_writes_and_reads_private_workspace(self):
        with tempfile.TemporaryDirectory() as directory:
            reply = execute("printf 'hello' > script.txt; cat script.txt; printf 'error' >&2", directory)
            self.assertEqual(reply, {"exit_code": 0, "stopped": None, "stdout": "hello", "stderr": "error"})
            self.assertEqual(Path(directory, "script.txt").read_text(), "hello")
        self.assertEqual(handle("other", {"op": "run", "command": "pwd"}), {"error": "denied"})

    def test_shell_returns_large_output_without_truncation(self):
        with tempfile.TemporaryDirectory() as directory:
            reply = execute("python3 -c 'print(100000 * \"x\")'", directory)
            self.assertIsNone(reply["stopped"])
            self.assertEqual(len(reply["stdout"]), 100001)
            reply = execute("python3 -c 'print(2000000 * \"x\")'", directory)
            self.assertIsNone(reply["stopped"])
            self.assertEqual(len(reply["stdout"]), 2_000_001)

    def test_shell_timeout_returns_partial_output(self):
        with tempfile.TemporaryDirectory() as directory:
            command = "printf hello; printf warning >&2; sleep 1; printf finished"
            reply = execute(command, directory, timeout_seconds=0.2)
            self.assertEqual(reply["stopped"], "timeout")
            self.assertEqual(reply["stdout"], "hello")
            self.assertEqual(reply["stderr"], "warning")
            reply = execute(command, directory, timeout_seconds=2)
            self.assertIsNone(reply["stopped"])
            self.assertEqual(reply["exit_code"], 0)
            self.assertEqual(reply["stdout"], "hellofinished")

    def test_shell_default_and_per_call_timeout(self):
        request = {"op": "run", "command": "pwd"}
        with patch("shell.execute", return_value={"exit_code": 0,"stopped":None}) as run, patch("shell.rpc",return_value={"ok":1}):
            self.assertEqual(DEFAULT_TIMEOUT_SECONDS, 60)
            handle("agent-manager", request)
            run.assert_called_once_with("pwd", "/data", None, timeout_seconds=60)
            run.reset_mock()
            handle("agent-manager", {**request, "timeout_seconds": 150})
            run.assert_called_once_with("pwd", "/data", None, timeout_seconds=150)
            self.assertEqual(handle("agent-manager", {**request, "timeout_seconds": 0}), {"error": "invalid_timeout"})
        with patch("dialogue_tools.service", return_value={"ok": True}) as service:
            self.assertEqual(call_tool("shell", {"command": "pwd", "timeout_seconds": 150}, {}, 4), {"ok": True})
            service.assert_called_once_with("agent-manager", {"op":"shell","request":{**request,"timeout_seconds":150}}, parent=4)

    def test_shell_title_is_used_in_agent_and_shell_activity(self):
        title = "データを集計する"
        timed_title = "集計結果を検証する"
        calls = [
            {"id": "first", "name": "shell", "arguments": {"command": "printf hello", "title": title}},
            {"id": "second", "name": "shell", "arguments": {"command": "sleep 1", "title": timed_title, "timeout_seconds": 0.2}},
        ]
        responses = [
            {"ok": {"calls": calls, "history": [], "fallback": False}},
            {"ok": {"exit_code": 0, "stopped": None, "stdout": "hello", "stderr": ""}},
            {"ok": {"exit_code": -9, "stopped": "timeout", "stdout": "", "stderr": ""}},
            {"ok": {"calls": [], "history": [], "text": "done"}},
        ]
        with patch("dialogue_tools.service", side_effect=responses) as service, \
             patch("dialogue_tools.rpc", side_effect=[{"ok": 2}, {"ok": 3}, {"ok": 4}, {"ok": 5}]) as rpc:
            answer = dialogue_turn(lambda: {"input": []}, {}, {}, 1)
        self.assertEqual(answer["ok"]["text"], "done")
        self.assertEqual(service.call_args_list[1].args, ("agent-manager", {"op":"shell","request":{"op":"run","command":"printf hello","title":title}}))
        self.assertEqual(service.call_args_list[1].kwargs, {"parent": 2})
        self.assertEqual(service.call_args_list[2].args, ("agent-manager", {"op":"shell","request":{"op":"run","command":"sleep 1","timeout_seconds":0.2,"title":timed_title}}))
        self.assertEqual(service.call_args_list[2].kwargs, {"parent": 4})
        self.assertEqual([x.kwargs for x in rpc.call_args_list], [
            {"title": title, "state": "start", "parent": 1},
            {"title": title, "state": "done", "parent": 2},
            {"title": timed_title, "state": "start", "parent": 1},
            {"title": timed_title + "（タイムアウト）", "state": "error", "parent": 4},
        ])

    def test_shell_title_validation_and_untitled_calls(self):
        with patch("dialogue_tools.service", return_value={"ok": True}) as service:
            self.assertEqual(call_tool("shell", {"command": "pwd", "title": ""}, {}, 1), {"error": "invalid_tool_arguments"})
            service.assert_not_called()
            self.assertEqual(call_tool("shell", {"command": "pwd"}, {}, 1), {"ok": True})
            service.assert_called_once_with("agent-manager", {"op":"shell","request":{"op":"run","command":"pwd"}}, parent=1)

    def test_generic_service_cannot_reach_dedicated_auth(self):
        context = {"containers": {"auth": {"protocol": "test", "running": True}},
                   "access": [["dialogue", "auth"]]}
        self.assertEqual(call_tool("service", {"to": "auth", "request": {"op": "verify"}}, context, None),
                         {"error": "service_not_available_to_dialogue"})

    def test_unknown_tool_and_invalid_proposal(self):
        self.assertEqual(call_tool("approve", {"id": "x"}, {}, None),
                         {"error": "unknown_tool_or_invalid_arguments"})
        self.assertEqual(call_tool("propose", {"changes": [{"action": "state"}], "message": "test", "include_sdk": True}, {}, None),
                         {"error": "invalid_sdk_inclusion"})

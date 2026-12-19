import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
from dialogue_tools import TOOLS, call_tool
from llm import valid_tools
from shell import DEFAULT_TIMEOUT_SECONDS, execute, handle


class DialogueToolsTest(unittest.TestCase):
    def test_native_tool_schemas(self):
        self.assertTrue(valid_tools(TOOLS))
        self.assertEqual({tool["name"] for tool in TOOLS}, {"shell", "definition", "propose", "service"})
        self.assertFalse(valid_tools(TOOLS + TOOLS[:1]))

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
        with patch("shell.execute", return_value={"exit_code": 0}) as run:
            self.assertEqual(DEFAULT_TIMEOUT_SECONDS, 60)
            handle("dialogue", request)
            run.assert_called_once_with("pwd", "/data", None, timeout_seconds=60)
            run.reset_mock()
            handle("dialogue", {**request, "timeout_seconds": 150})
            run.assert_called_once_with("pwd", "/data", None, timeout_seconds=150)
            self.assertEqual(handle("dialogue", {**request, "timeout_seconds": 0}), {"error": "invalid_timeout"})
        with patch("dialogue_tools.service", return_value={"ok": True}) as service:
            self.assertEqual(call_tool("shell", {"command": "pwd", "timeout_seconds": 150}, {}, 4), {"ok": True})
            service.assert_called_once_with("shell", {**request, "timeout_seconds": 150}, parent=4)

    def test_generic_service_cannot_reach_dedicated_auth(self):
        context = {"containers": {"auth": {"protocol": "test", "running": True}},
                   "access": [["dialogue", "auth"]]}
        self.assertEqual(call_tool("service", {"to": "auth", "request": {"op": "verify"}}, context, None),
                         {"error": "service_not_available_to_dialogue"})

    def test_unknown_tool_and_invalid_proposal(self):
        self.assertEqual(call_tool("approve", {"id": "x"}, {}, None),
                         {"error": "unknown_tool_or_invalid_arguments"})
        self.assertEqual(call_tool("propose", {"change": {"action": "state"}, "message": "test", "include_sdk": True}, {}, None),
                         {"error": "invalid_sdk_inclusion"})

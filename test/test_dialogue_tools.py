import tempfile
import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
from dialogue_tools import decode_tool, call_tool
from shell import execute, handle


class DialogueToolsTest(unittest.TestCase):
    def test_structured_tool_selection(self):
        self.assertIsNone(decode_tool("Run a command"))
        self.assertIsNone(decode_tool('{"tool":"shell","arguments":"echo"}'))
        self.assertEqual(decode_tool('{"tool":"shell","arguments":{"command":"pwd"}}'),
                         {"tool": "shell", "arguments": {"command": "pwd"}})

    def test_shell_writes_and_reads_private_workspace(self):
        with tempfile.TemporaryDirectory() as directory:
            reply = execute("printf 'hello' > script.txt; cat script.txt; printf 'error' >&2", directory)
            self.assertEqual(reply, {"exit_code": 0, "stopped": None, "stdout": "hello", "stderr": "error"})
            self.assertEqual(Path(directory, "script.txt").read_text(), "hello")
        self.assertEqual(handle("other", {"op": "run", "command": "pwd"}), {"error": "denied"})

    def test_shell_output_bound(self):
        with tempfile.TemporaryDirectory() as directory:
            reply = execute("python3 -c 'print(100000 * \"x\")'", directory)
            self.assertEqual(reply["stopped"], "output_limit")
            self.assertEqual(len(reply["stdout"]), 16000)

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

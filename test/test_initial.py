import socket
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
import sdk
import llm
import http_proxy
import network


class InitialContracts(unittest.TestCase):
    def test_json_framing(self):
        left, right = socket.socketpair()
        with left, right, right.makefile("rb") as reader:
            sdk.write(left, {"op": "send", "body": "日本語"})
            self.assertEqual(sdk.read(reader), {"op": "send", "body": "日本語"})

    def test_credential_api_is_not_a_completion_permission(self):
        self.assertEqual(llm.handle("dialogue", {"op": "credential_status"}), {"error": "denied"})

    def test_invalid_method(self):
        self.assertEqual(http_proxy.handle("task", {"op": "request", "method": "TRACE", "url": "https://example.org"}), {"error": "invalid_request"})

    def test_nonpublic_destination(self):
        with self.assertRaises(ValueError):
            network.public_http("GET", "http://127.0.0.1/")


if __name__ == "__main__":
    unittest.main()

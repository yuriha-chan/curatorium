import json
import tempfile
import time
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlencode, urlsplit

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa
import providers
import llm


class ChatGPTAuthenticationTest(unittest.TestCase):
    def test_callback_is_bound_to_session_attempt_and_issued_client(self):
        previous_data, previous_pending = providers.DATA, providers.pending
        try:
            with tempfile.TemporaryDirectory() as directory:
                providers.DATA = Path(directory)
                started = llm.handle("root", {"op": "oauth_begin", "owner": "session"})["ok"]
                params = parse_qs(urlsplit(started["url"]).query)
                self.assertEqual(params["redirect_uri"], [providers.CALLBACK])
                state = params["state"][0]
                callback = providers.CALLBACK + "?" + urlencode({
                    "state": state, "code": "test-code", "client_id": "oaiapp_test",
                    "scope": providers.SCOPES})
                self.assertEqual(providers.callback_fields(callback, providers.pending), ("test-code", "oaiapp_test"))
                self.assertEqual(llm.handle("root", {"op": "oauth_finish", "owner": "other", "callback": callback}),
                                 {"error": "chatgpt_authorization_expired"})
                self.assertEqual(llm.handle("root", {"op": "oauth_finish", "owner": "session",
                                                    "callback": callback.replace(state, "different")}),
                                 {"error": "chatgpt_invalid_state"})
                self.assertEqual(llm.handle("root", {"op": "oauth_finish", "owner": "session",
                                                    "callback": providers.CALLBACK + "?state=" + state + "&error=access_denied"}),
                                 {"error": "chatgpt_authorization_denied"})
                self.assertIsNone(providers.pending)
        finally:
            providers.DATA, providers.pending = previous_data, previous_pending

    def test_signed_identity_and_plan_permission(self):
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        public = json.loads(jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key()))
        public["kid"] = "test-key"
        now = int(time.time())
        identity = jwt.encode({"iss": "https://auth.openai.com", "aud": "oaiapp_test", "sub": "identity",
                               "iat": now, "exp": now + 600, "nonce": "expected"}, key,
                              algorithm="RS256", headers={"kid": "test-key"})
        self.assertEqual(providers.verify_id_token(identity, "oaiapp_test", "expected", [public])["sub"], "identity")
        with self.assertRaises(ValueError):
            providers.verify_id_token(identity, "oaiapp_test", "wrong", [public])
        response = {"scope": providers.SCOPES, "access_token": "access", "refresh_token": "refresh",
                    "token_type": "Bearer", "expires_in": 3600}
        self.assertEqual(providers.token_record(response, {"client_id": "oaiapp_test"})["refresh_token"], "refresh")
        with self.assertRaisesRegex(providers.ChatGPTAuthError, "plan_permission_required"):
            providers.token_record({**response, "scope": "openid"}, {})

    def test_native_tool_call_is_normalized_to_dialogue_contract(self):
        from dialogue_tools import decode_tool
        text = providers.chat_completion_text({"content": None, "tool_calls": [{
            "type": "function", "function": {"name": "shell", "arguments": '{"command":"pwd"}'}}]})
        self.assertEqual(decode_tool(text), {"tool": "shell", "arguments": {"command": "pwd"}})

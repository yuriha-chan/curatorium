import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
import providers
import llm


class GoAuthenticationTest(unittest.TestCase):
    def test_device_authorization_uses_a_session_bound_attempt(self):
        attempt = providers.go_device_attempt({
            "device_code": "private-device-credential", "user_code": "ABCD-EFGH",
            "verification_uri_complete": "/console/device?user_code=ABCD-EFGH",
            "expires_in": 300, "interval": 5,
        }, "administrator-session", "curatorium-client")
        view = providers.go_attempt_view(attempt)
        self.assertEqual(view["url"], "https://opencode.ai/console/device?user_code=ABCD-EFGH")
        self.assertEqual(view["user_code"], "ABCD-EFGH")
        self.assertEqual(set(view), {"id", "url", "user_code", "expires_in", "retry_after"})
        providers.go_pending = attempt
        try:
            with self.assertRaisesRegex(providers.GoAuthError, "go_authorization_expired"):
                providers.go_poll("another-session", view["id"])
            self.assertEqual(providers.go_poll("administrator-session", view["id"])["state"], "pending")
            self.assertTrue(providers.go_cancel("administrator-session", view["id"])["cancelled"])
            self.assertIsNone(providers.go_pending)
        finally:
            providers.go_pending = None

    def test_oauth_token_rotation_preserves_selected_workspace(self):
        token = providers.go_token_record({
            "access_token": "access-1", "refresh_token": "refresh-1", "expires_in": 3600,
            "token_type": "Bearer", "org_id": "workspace-1",
        }, "curatorium-client")
        self.assertGreater(token["expires_at"], time.time())
        replacement = providers.go_token_record({
            "access_token": "access-2", "refresh_token": "refresh-2", "expires_in": 3600,
        }, "curatorium-client", token)
        self.assertEqual(providers.go_headers(replacement),
                         {"Authorization": "Bearer access-2", "x-org-id": "workspace-1"})
        self.assertEqual(replacement["refresh_token"], "refresh-2")
        self.assertEqual(providers.go_headers({"key": "existing-key"}), {"Authorization": "Bearer existing-key"})
        with self.assertRaisesRegex(providers.GoAuthError, "go_workspace_changed"):
            providers.go_token_record({
                "access_token": "access-3", "refresh_token": "refresh-3", "expires_in": 3600,
                "org_id": "different-workspace",
            }, "curatorium-client", replacement)

    def test_go_inference_uses_the_installation_session_id(self):
        reply = b'{"choices":[{"message":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}'
        with tempfile.TemporaryDirectory() as path, patch.object(providers, "DATA", Path(path)), \
                patch.object(providers, "public_http", return_value=(200, "application/json", reply)) as http:
            providers.save_file("opencode-go.json", {"method": "key", "key": "test-key"})
            self.assertEqual(providers.infer("opencode-go", "model", [{"role": "user", "content": "x"}])["text"], "ok")
            self.assertEqual(http.call_args.args[3]["x-opencode-session"], providers.session_id())
            providers.infer("opencode-go", "model", [{"role": "user", "content": "x"}], session="ses_other")
            self.assertEqual(http.call_args.args[3]["x-opencode-session"], "ses_other")

    def test_dialogue_cannot_initiate_or_poll_provider_sign_in(self):
        for op in ("go_oauth_begin", "go_oauth_poll", "go_oauth_cancel", "go_connect"):
            self.assertEqual(llm.handle("dialogue", {"op": op}), {"error": "denied"})

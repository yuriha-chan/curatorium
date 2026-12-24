import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import llm
import providers
import root


class ChatGPTCatalogTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.addCleanup(llm.MODEL_ROUTES.clear)
        llm.MODEL_ROUTES.clear()
        self.addCleanup(patch.stopall)
        data = Path(self.directory.name)
        patch.object(providers, "DATA", data).start()
        patch.object(llm, "CREDENTIAL", data / "credential.json").start()
        providers.save_file("chatgpt.json", {
            "client_id": "oaiapp_test", "sharing": True, "access_token": "test-access",
            "expires_at": time.time() + 3600,
        })

    def test_full_account_catalog_is_used_for_both_model_selectors(self):
        entries = [
            {"slug": "hidden", "visibility": "hide"},
            *({"slug": f"model-{i}", "display_name": f"Model {i}", "visibility": "list"}
              for i in range(120)),
            {"slug": "no-name", "visibility": "list"},
        ]
        # The raw metadata may be much larger than the compact selector response.
        entries[1]["metadata"] = "x" * 600_000
        raw = json.dumps({"models": entries}).encode()
        with patch.object(providers, "public_http", return_value=(200, "application/json", raw)) as request:
            admin = llm.handle("root", {"op": "provider_models", "provider": "chatgpt"}, scopes=("basic", "admin"))
            catalogue = admin["ok"]
            self.assertEqual(len(catalogue), 121)
            self.assertEqual(catalogue[0], {"id": "model-0", "name": "Model 0"})
            self.assertEqual(catalogue[-1], {"id": "no-name", "name": "no-name"})
            request.assert_called_once_with("GET", providers.RESOURCE + "/models",
                                           headers={"Authorization": "Bearer test-access", "Accept": "application/json"})
            dialogue = llm.handle("dialogue", {"op": "available_models"})["ok"]
            self.assertEqual(dialogue["errors"], {})
            self.assertEqual(dialogue["models"], [
                {"provider": "chatgpt", "model": m["id"], "name": m["name"]} for m in catalogue])
            self.assertEqual(llm.handle("root", {"op": "provider_select", "provider": "chatgpt", "model": "model-119"}, scopes=("basic", "admin")),
                             {"ok": True})
            self.assertEqual(providers.read_file("active-provider.json"), {"provider": "chatgpt", "model": "model-119"})

    def test_catalog_scope_reads_only_the_model_listing(self):
        raw = json.dumps({"models": [{"slug": "model-a", "visibility": "list"}]}).encode()
        with patch.object(providers, "public_http", return_value=(200, "application/json", raw)):
            listed = llm.handle("model-catalog", {"op": "available_models"}, scopes=("catalog",))
            self.assertEqual(listed["ok"]["models"], [{"provider": "chatgpt", "model": "model-a", "name": "model-a"}])
            for op in ("responses", "resolve_model", "provider_status", "credential_status", "complete"):
                self.assertEqual(llm.handle("model-catalog", {"op": op}, scopes=("catalog",)), {"error": "denied"})
            self.assertEqual(llm.handle("other-service", {"op": "available_models"}), {"error": "denied"})

    def test_responses_requests_share_one_session_id_header(self):
        raw = json.dumps({"status": "completed", "output": [
            {"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": "ok"}]}]}).encode()
        headers = []
        def http(method, url, body, sent, **options):
            headers.append(sent)
            return 200, "application/json", raw
        with patch.object(providers, "public_http", side_effect=http):
            for conversation in ("first", "second"):
                self.assertEqual(providers.infer("chatgpt", "model", "dialogue", [{"role": "user", "content": "x"}],
                                                 conversation=conversation)["text"], "ok")
        self.assertEqual(len(headers), 2)
        self.assertTrue(headers[0]["session-id"])
        self.assertEqual(headers[0]["session-id"], headers[1]["session-id"])
        self.assertEqual(providers.read_file("chatgpt-session.json"), {"id": headers[0]["session-id"]})

    def test_auxiliary_model_is_selectable_and_used_for_title_requests(self):
        raw = json.dumps({"models":[{"slug":"cheap","visibility":"list"},{"slug":"expensive","visibility":"list"}]}).encode()
        with patch.object(providers,"public_http",return_value=(200,"application/json",raw)):
            self.assertEqual(llm.handle("root",{"op":"auxiliary_select","provider":"chatgpt","model":"cheap"},scopes=("basic","admin")),{"ok":True})
            self.assertEqual(providers.read_file("auxiliary-provider.json"),{"provider":"chatgpt","model":"cheap"})
            status = llm.handle("root",{"op":"provider_status"},scopes=("basic","admin"))["ok"]
            self.assertEqual(status["auxiliary"],{"provider":"chatgpt","model":"cheap"})
            route = llm.handle("agent/a-1",{"op":"resolve_auxiliary_model"})["ok"]
            self.assertEqual((route["provider"],route["model"]),("chatgpt","cheap"))
            providers.save_file("active-provider.json",{"provider":"chatgpt","model":"expensive"})
            (Path(self.directory.name)/"auxiliary-provider.json").unlink()
            route = llm.handle("agent/a-1",{"op":"resolve_auxiliary_model"})["ok"]
            self.assertEqual((route["provider"],route["model"]),("chatgpt","expensive"))

    def test_catalogue_failures_are_not_reported_as_an_empty_list(self):
        for reply, expected in [
            ((403, "application/json", b'{"detail":"private detail"}'), {"error": "provider_request_failed", "status": 403}),
            ((403, "application/json", b'{"error":{"code":"subscription_sharing_user_not_eligible","message":"private detail"}}'),
             {"error": "provider_request_failed", "status": 403, "provider_error": "subscription_sharing_user_not_eligible"}),
            ((200, "application/json", b'{"data":[]}'), {"error": "invalid_provider_response"}),
            ((200, "application/json", b'{"models":[{"slug":"hidden","visibility":"hide"}]}'), {"error": "chatgpt_no_models"}),
        ]:
            with self.subTest(expected=expected), patch.object(providers, "public_http", return_value=reply):
                self.assertEqual(llm.handle("root", {"op": "provider_models", "provider": "chatgpt"}, scopes=("basic", "admin")), expected)
                dialogue = llm.handle("dialogue", {"op": "available_models"})["ok"]
                self.assertEqual(dialogue["errors"], {"chatgpt": expected})
                self.assertEqual(dialogue["models"], [])
                self.assertTrue(providers.status()["chatgpt"]["connected"])

    def test_catalogue_read_requires_session_but_not_sudo(self):
        with patch.object(root, "authenticate", return_value={"ok": {"session_id": "test"}}) as auth, \
                patch.object(root, "service", return_value={"ok": []}) as service:
            self.assertEqual(root.handle({"op": "provider_models", "provider": "chatgpt"}), {"ok": []})
            auth.assert_called_once_with({"op": "provider_models", "provider": "chatgpt"}, sudo=False)
            service.assert_called_once_with("llm", {"op": "provider_models", "provider": "chatgpt"})
            root.handle({"op": "provider_select", "provider": "chatgpt", "model": "model"})
            self.assertTrue(auth.call_args.kwargs["sudo"])
        with patch.object(root, "authenticate", return_value={"error": "session_required"}):
            self.assertEqual(root.handle({"op": "provider_models", "provider": "chatgpt"}), {"error": "session_required"})

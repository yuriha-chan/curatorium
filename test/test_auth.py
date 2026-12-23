import base64
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import dialogue
import root
import sdk

import cbor2
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from auth import Auth

ORIGIN = "https://curatorium.example"
RP = "curatorium.example"


def b64(data):
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


class Passkey:
    def __init__(self, number):
        self.key = ec.generate_private_key(ec.SECP256R1())
        self.id = bytes([number]) * 32
        self.counter = 0

    def credential(self, challenge, registration=False):
        client = json.dumps({"type": "webauthn.create" if registration else "webauthn.get",
                             "challenge": challenge, "origin": ORIGIN, "crossOrigin": False}).encode()
        auth_data = hashlib.sha256(RP.encode()).digest()
        if registration:
            point = self.key.public_key().public_numbers()
            cose = cbor2.dumps({1: 2, 3: -7, -1: 1, -2: point.x.to_bytes(32, "big"), -3: point.y.to_bytes(32, "big")})
            auth_data += b"\x45" + bytes(4) + bytes(16) + len(self.id).to_bytes(2, "big") + self.id + cose
            response = {"clientDataJSON": b64(client), "attestationObject": b64(cbor2.dumps({"fmt": "none", "attStmt": {}, "authData": auth_data}))}
        else:
            self.counter += 1
            auth_data += b"\x05" + self.counter.to_bytes(4, "big")
            signature = self.key.sign(auth_data + hashlib.sha256(client).digest(), ec.ECDSA(hashes.SHA256()))
            response = {"clientDataJSON": b64(client), "authenticatorData": b64(auth_data), "signature": b64(signature), "userHandle": None}
        return {"id": b64(self.id), "rawId": b64(self.id), "type": "public-key", "response": response}


class AuthenticationTest(unittest.TestCase):
    def test_service_failure_is_not_a_login_requirement(self):
        request = {"op": "workspace_list", "session": "session", "sudo": "sudo"}
        admin_request = {**request, "op": "status"}
        with patch.object(sdk, "service", return_value={"error": "service_denied", "detail": "auth"}), \
             patch.object(dialogue, "service") as manager:
            expected = {"error": "auth_service_failed", "detail": "service_denied"}
            self.assertEqual(dialogue.handle(request), expected)
            self.assertEqual(root.handle(admin_request), expected)
            manager.assert_not_called()
        with patch.object(sdk, "service", side_effect=OSError("socket closed")):
            self.assertEqual(dialogue.handle(request), {"error": "auth_service_failed", "detail": "connection_failed"})
        with patch.object(sdk, "service", return_value={"ok": {"authenticated": False, "sudo": False}}):
            self.assertEqual(dialogue.handle(request), {"error": "session_required"})
        with patch.object(sdk, "service", return_value={"ok": {"authenticated": True, "sudo": False}}), \
             patch.object(dialogue, "service", return_value={"error": "service_denied", "detail": "agent-manager"}) as manager:
            self.assertEqual(dialogue.handle(request), {"error": "service_denied", "detail": "agent-manager"})
            self.assertEqual(root.handle({**request, "op": "apply_changes"}), {"error": "sudo_required"})
            manager.assert_called_once_with("agent-manager", {"op": "workspace_list"})

    def test_initialization_password_remains_valid_until_passkey_registration(self):
        with tempfile.TemporaryDirectory() as path:
            config = {"origin": ORIGIN, "rp_id": RP}
            auth = Auth(Path(path), config)
            password = auth.host({"op": "bootstrap"})["ok"]["password"]
            auth.db.close()
            auth = Auth(Path(path), config)
            self.assertEqual(auth.host({"op": "bootstrap"})["ok"]["password"], password)
            for _ in range(10):
                self.assertEqual(auth.host({"op": "register_begin", "password": "incorrect"})["error"], "initialization_denied")
            for _ in range(65):
                registration = auth.host({"op": "register_begin", "password": password})["ok"]
            key = Passkey(3)
            reply = auth.host({"op": "register_finish", "id": registration["id"],
                               "credential": key.credential(registration["options"]["challenge"], True)})
            self.assertIn("session", reply["ok"])
            self.assertEqual(auth.db.execute("SELECT count(*) FROM initialization").fetchone()[0], 0)
            auth.db.close()
            auth = Auth(Path(path), config)
            self.assertEqual(auth.host({"op": "bootstrap"}), {"ok": {"password": None, "initialized": True}})
            self.assertEqual(auth.host({"op": "register_begin", "password": password})["error"], "sudo_required")
            auth.db.close()

    def test_registration_login_sudo_and_additional_passkey(self):
        with tempfile.TemporaryDirectory() as path:
            auth = Auth(Path(path), {"origin": ORIGIN, "rp_id": RP, "session_seconds": 7200, "sudo_seconds": 300, "challenge_seconds": 120})
            def host(op, **fields):
                return auth.host({"op": op, **fields})
            def ceremony(purpose, key, **fields):
                result = host(purpose + "_begin", **fields)["ok"]
                return host(purpose + "_finish", id=result["id"], credential=key.credential(result["options"]["challenge"], purpose == "register"), **fields)
            password = host("bootstrap")["ok"]["password"]
            self.assertEqual(host("register_begin", password="incorrect")["error"], "initialization_denied")
            first = Passkey(1)
            issued = ceremony("register", first, password=password)["ok"]
            self.assertEqual(issued["expires_in"], 7200)
            session = issued["session"]
            self.assertIsNone(host("bootstrap")["ok"]["password"])
            self.assertEqual(host("register_begin", password=password)["error"], "sudo_required")
            self.assertTrue(auth.verify("dialogue", {"op": "verify", "session": session})["ok"]["authenticated"])
            self.assertFalse(auth.verify("root", {"op": "verify", "session": session})["ok"]["sudo"])
            issued = ceremony("sudo", first, session=session)["ok"]
            self.assertEqual(issued["expires_in"], 300)
            sudo = issued["sudo_token"]
            self.assertTrue(auth.verify("root", {"op": "verify", "session": session, "sudo": sudo})["ok"]["sudo"])
            second = Passkey(2)
            self.assertTrue(ceremony("register", second, session=session, sudo=sudo)["ok"]["registered"])
            for n in range(3, 35):
                self.assertTrue(ceremony("register", Passkey(n), session=session, sudo=sudo)["ok"]["registered"])
            other = ceremony("login", second)["ok"]["session"]
            self.assertFalse(host("status", session=other, sudo=sudo)["ok"]["sudo"])
            host("logout", session=session)
            self.assertFalse(host("status", session=session, sudo=sudo)["ok"]["authenticated"])
            auth.db.close()
            reopened = Auth(Path(path), {"origin": ORIGIN, "rp_id": RP})
            self.assertIsNone(reopened.initial_password)
            self.assertEqual(reopened.count(), 34)
            reopened.db.close()

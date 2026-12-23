"""Subtype plumbing must preserve choices, not invent routing or inheritance."""
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
import agent_manager as manager
import agent_tools
import dialogue_tools
import root
import workspace


class SubtypeIntegrationTest(unittest.TestCase):
    def test_generic_instance_tool_forwards_optional_membership(self):
        for membership in ({}, {"subtype": None}, {"subtype": "restricted"}):
            args = {"type": "shell", "instance": "worker", **membership}
            with patch.object(dialogue_tools, "rpc", return_value={"ok": True}) as rpc:
                self.assertEqual(dialogue_tools.call_tool("instantiate", args, {}, None), {"ok": True})
                rpc.assert_called_once_with("instantiate", **args)
        for value in ([], {}, 5, False):
            with patch.object(dialogue_tools, "rpc") as rpc:
                dialogue_tools.call_tool("instantiate", {"type": "shell", "instance": "worker", "subtype": value}, {}, None)
                rpc.assert_not_called()

    def test_manager_persists_explicit_provisioning_choices_only(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(manager, "DB", Path(directory, "registry.db")), patch.object(manager, "provision"):
            cid = manager.create(subtype="restricted", shell_subtype="offline")["ok"]
            setup = manager.get_agent(cid)["setup"]
            self.assertEqual((setup["subtype"], setup["shell_subtype"]), ("restricted", "offline"))
            child = manager.create(parent=manager.get_agent(cid))["ok"]
            self.assertIsNone(manager.get_agent(child)["setup"]["subtype"])
            self.assertIsNone(manager.get_agent(child)["setup"]["shell_subtype"])
            for value in (False, [], "not/a/subtype"):
                with self.assertRaisesRegex(ValueError, "invalid_subtype"):
                    manager.create(subtype=value)

    def test_provisioning_retries_reject_membership_conflict(self):
        with tempfile.TemporaryDirectory() as directory, patch.object(manager, "DB", Path(directory, "registry.db")), patch.object(workspace, "ROOT", directory):
            with patch.object(manager, "provision"):
                cid = manager.create(subtype="restricted")["ok"]
            row = manager.get_agent(cid)
            cfg = {"containers": {manager.agent_name(cid): {"subtype": None, "workspace_allocation": row["mounts"]}}}
            with patch.object(manager, "rpc", return_value={"ok": cfg}) as rpc:
                manager.provision(cid)
                rpc.assert_called_once_with("design_context")
            self.assertEqual(manager.get_agent(cid)["setup"]["error"], "instance_subtype_conflict")

    def test_review_and_export_keep_both_security_models(self):
        models = [{"type": "shell", "subtype": None, "security": "Parent promises"},
                  {"type": "shell", "subtype": "restricted", "security": "Additional promises"}]
        definition = {"manifest": {"files": {"main.py": "pass"}, "security": "Parent promises"},
                      "subtype": "restricted", "effective_security_models": models}
        self.assertEqual(root.review_definition(definition, False)["effective_security_models"], models)
        with tempfile.TemporaryDirectory() as directory, patch.object(workspace, "ROOT", directory):
            workspace.export_definition(definition, "export")
            self.assertEqual(json.loads(Path(directory, "export/effective_security_models.json").read_text()), models)

    def test_manager_tools_expose_only_explicit_choices(self):
        schemas = {t["name"]: t["parameters"]["properties"] for t in agent_tools.TOOLS}
        self.assertIn("subtype", schemas["spawn_agent"])
        self.assertIn("shell_subtype", schemas["spawn_agent"])
        self.assertIn("subtype", schemas["shell_create"])


if __name__ == "__main__":
    unittest.main()

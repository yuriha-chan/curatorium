import io
import json
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "initial"))
import agent_manager as manager
import agent_tools
import sdk
import shell
import workspace


class StopServe(BaseException):
    pass


class FakeSocket:
    def __init__(self, initial, payload=b""):
        self.initial = initial
        self.payload = payload
        self.sent = []
        self.closed = False

    def connect(self, path):
        if not self.initial:
            raise StopServe()

    def makefile(self, mode):
        return io.BytesIO(self.payload)

    def sendall(self, data):
        self.sent.append(json.loads(data))

    def close(self):
        self.closed = True

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


class ShellSleepPolicyTest(unittest.TestCase):
    def test_tool_schema_and_dispatch_forward_policy_and_handle(self):
        schema = next(t for t in agent_tools.TOOLS if t["name"] == "shell_sleep_policy")["parameters"]
        self.assertEqual(schema["properties"]["policy"]["enum"], ["keep_awake", "idle", "immediate"])
        self.assertEqual(schema["required"], [])
        with patch.object(agent_tools, "service", return_value={"ok": {"policy": "idle"}}) as service:
            reply = agent_tools.dispatch("shell_sleep_policy", {"policy": "idle", "instance": "s-2"}, None, None)
        self.assertEqual(reply, {"ok": {"policy": "idle"}})
        service.assert_called_once_with("agent-manager",
            {"op": "shell_sleep_policy", "policy": "idle", "instance": "s-2"},
            parent=None, cancellation=None)

    def test_manager_resolves_owned_shell_and_does_not_forward_other_operations(self):
        with tempfile.TemporaryDirectory() as path, \
             patch.object(manager, "DB", Path(path, "registry.sqlite3")), \
             patch.object(workspace, "ROOT", path), \
             patch.object(manager, "provision"), \
             patch.object(manager, "service", return_value={"ok": {"policy": "idle"}}) as service:
            cid = manager.create(title="Owner")["ok"]
            with manager.database() as db:
                sid = db.execute("INSERT INTO shells(agent,title,mounts) VALUES(?,?,?)",
                                 (cid, "Extra", "{}")).lastrowid
            owner = {"type": "agent", "instance": f"a-{cid}", "id": "g", "scope": ["basic"]}
            self.assertEqual(manager.handle(owner, {"op": "shell_sleep_policy", "policy": "idle"}),
                             {"ok": {"policy": "idle"}})
            service.assert_called_once_with(manager.shell_name(cid), {"op": "sleep_policy", "policy": "idle"})
            service.reset_mock()
            manager.handle(owner, {"op": "shell_sleep_policy"})
            service.assert_called_once_with(manager.shell_name(cid), {"op": "sleep_policy"})
            service.reset_mock()
            manager.handle(owner, {"op": "shell_sleep_policy", "instance": f"s-{sid}", "policy": "immediate"})
            service.assert_called_once_with(manager.shell_name(cid, sid),
                                            {"op": "sleep_policy", "policy": "immediate"})
            service.reset_mock()
            for request in ({"op": "shell_sleep_policy", "policy": "stop"},
                            {"op": "shell_sleep_policy", "policy": None},
                            {"op": "shell_sleep_policy", "target": "root"},
                            {"op": "shell_sleep_policy", "policy": "idle", "instance": "s-999"},
                            {"op": "shell_sleep_policy", "policy": "idle", "instance": "../x"}):
                self.assertEqual(manager.handle(owner, request), {"error": "invalid_sleep_policy"}
                                 if "policy" in request and request["policy"] not in manager.SLEEP_POLICIES
                                 or "target" in request else {"error": "shell_denied"})
                service.assert_not_called()
            other = manager.create(title="Other")["ok"]
            foreign = {"type": "agent", "instance": f"a-{other}", "id": "g", "scope": ["basic"]}
            self.assertEqual(manager.handle(foreign, {"op": "shell_sleep_policy", "instance": f"s-{sid}"}),
                             {"error": "shell_denied"})
            service.assert_not_called()

    def test_manager_and_shell_round_trip_stores_policy(self):
        with tempfile.TemporaryDirectory() as path, \
             patch.object(manager, "DB", Path(path, "registry.sqlite3")), \
             patch.object(workspace, "ROOT", path), \
             patch.object(manager, "provision"), \
             patch.object(shell, "SLEEP_POLICY", Path(path, "sleep_policy")):
            cid = manager.create(title="Owner")["ok"]
            owner = {"type": "agent", "instance": f"a-{cid}", "id": "g", "scope": ["basic"]}
            targets = []
            def forward(target, request):
                targets.append((target, request))
                return shell.handle("agent-manager", request)
            with patch.object(manager, "service", side_effect=forward):
                self.assertEqual(manager.handle(owner, {"op": "shell_sleep_policy", "policy": "idle"}),
                                 {"ok": {"policy": "idle"}})
                self.assertEqual(manager.handle(owner, {"op": "shell_sleep_policy"}),
                                 {"ok": {"policy": "idle"}})
            self.assertEqual(targets, [(manager.shell_name(cid), {"op": "sleep_policy", "policy": "idle"}),
                                       (manager.shell_name(cid), {"op": "sleep_policy"})])
            self.assertEqual(Path(path, "sleep_policy").read_text(), "idle")

    def test_shell_policy_default_validation_and_application(self):
        with tempfile.TemporaryDirectory() as path:
            policy = Path(path, "sleep_policy")
            with patch.object(shell, "SLEEP_POLICY", policy), patch.object(shell, "rpc") as rpc:
                self.assertEqual(shell.handle("agent-manager", {"op": "sleep_policy"}),
                                 {"ok": {"policy": "idle"}})
                shell.apply_sleep_policy()
                rpc.assert_called_once_with("sleep", now=False)
                self.assertEqual(shell.handle("agent-manager", {"op": "sleep_policy", "policy": "immediate"}),
                                 {"ok": {"policy": "immediate"}})
                rpc.reset_mock()
                shell.apply_sleep_policy()
                rpc.assert_called_once_with("sleep", now=True)
                for request in ({"op": "sleep_policy", "policy": "stop"},
                                {"op": "sleep_policy", "policy": None},
                                {"op": "sleep_policy", "command": "true"}):
                    self.assertEqual(shell.handle("agent-manager", request), {"error": "invalid_sleep_policy"})
                self.assertEqual(shell.handle("agent", {"op": "sleep_policy"}), {"error": "denied"})
                self.assertEqual(shell.handle("agent-manager", {"op": "run", "command": ""}),
                                 {"error": "invalid_command"})
                policy.write_text("unknown")
                self.assertEqual(shell.read_sleep_policy(), "idle")
                policy.write_text("keep_awake")
                rpc.reset_mock()
                shell.apply_sleep_policy()
                rpc.assert_not_called()

    def test_serve_after_request_runs_after_response_and_close(self):
        hello = {"ok": True, "source": {"type": "agent-manager", "instance": "default"}}
        request = {"op": "sleep_policy"}
        payload = (json.dumps(hello) + "\n" + json.dumps(request) + "\n").encode()
        sockets = []
        def factory(family, kind):
            sock = FakeSocket(len(sockets) == 0, payload if not sockets else b"")
            sockets.append(sock)
            return sock
        observed = []
        def after_request():
            observed.append((sockets[0].closed, list(sockets[0].sent)))
        fake_socket = types.SimpleNamespace(socket=factory, AF_UNIX=1, SOCK_STREAM=2)
        with tempfile.TemporaryDirectory() as path, \
             patch.object(sdk, "socket", fake_socket), patch.object(sdk, "SOCKET", "unused"), \
             patch.object(shell, "SLEEP_POLICY", Path(path, "sleep_policy")):
            with self.assertRaises(StopServe):
                sdk.serve(lambda identity, request, client: shell.handle(identity["type"], request, client),
                          pass_socket=True, after_request=after_request)
        self.assertEqual(observed, [(True, [{"op": "accept"}, {"ok": {"policy": "idle"}}])])


if __name__ == "__main__":
    unittest.main()

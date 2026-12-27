import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch
import sys

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"initial"))
import agent
import agent_manager as manager
import agent_tools
import conversation
import workspace
import dialogue
from sdk import Cancellation


class AgentManagerTest(unittest.TestCase):
    def test_project_allocations_and_message_authority(self):
        with tempfile.TemporaryDirectory() as path, patch.object(manager,"DB",Path(path,"registry.sqlite3")), patch.object(workspace,"ROOT",path), patch.object(manager,"provision"), patch.object(manager,"kick"):
            user = {"type":"dialogue","instance":"default","id":"generation","scope":["admin"]}
            self.assertEqual(manager.handle(user,{"op":"project_create","name":"project-a","title":"Project A"}),{"ok":"project-a"})
            parent = manager.create(title="Research",project="project-a")["ok"]
            owner = manager.get_agent(parent)
            child = manager.create(title="Review",parent=owner,project="project-a",share=True)["ok"]
            sub = manager.get_agent(child)
            self.assertEqual(owner["mounts"]["context/common"],"rw")
            self.assertEqual(sub["mounts"]["context/common"],"ro")
            self.assertEqual(sub["mounts"]["project/project-a"],"rw")
            self.assertNotIn(f"conversation/{parent}",sub["mounts"])
            self.assertNotIn(f"attachment/{parent}",sub["mounts"])
            self.assertEqual(sub["mounts"][f"attachment/{child}"],"ro")
            independent = manager.create(title="Independent")["ok"]
            local = manager.create(title="Local",parent=manager.get_agent(independent),share=True)["ok"]
            self.assertEqual(manager.get_agent(local)["mounts"],{
                "context/common":"ro", f"conversation/{local}":"rw",
                f"attachment/{local}":"ro", f"conversation/{independent}/workspace":"rw"})
            isolated = manager.create(title="Isolated",parent=owner,project="project-a")["ok"]
            self.assertEqual(manager.get_agent(isolated)["mounts"],{
                "context/common":"ro", f"conversation/{isolated}":"rw", f"attachment/{isolated}":"ro"})
            outside = manager.create(title="Other")["ok"]
            child_identity={"type":"agent","instance":f"a-{child}","id":"generation","scope":["basic"]}
            self.assertEqual(manager.handle(child_identity,{"op":"send_message","to":outside,"text":"secret"}),{"error":"agent_access_denied"})
            self.assertEqual(manager.handle(child_identity,{"op":"send_message","to":parent,"text":"result"}),{"ok":True})
            with manager.database() as db:
                queued = db.execute("SELECT target,message FROM mailbox").fetchone()
                self.assertEqual(queued["target"],parent)
                self.assertEqual(json.loads(queued["message"])["sender"],child)
            with self.assertRaises(ValueError):
                manager.read_source(sub,f"conversation/{parent}/context/summary.md")
            self.assertEqual(manager.handle(child_identity,{"op":"workspace_get","path":"anything"}),{"error":"unknown_operation"})
            self.assertEqual(manager.handle(child_identity,{"op":"shell","instance":"s-999","request":{"op":"run","command":"pwd"}}),{"error":"shell_denied"})

    def test_spawn_delivers_work_linked_to_the_parent_response(self):
        with tempfile.TemporaryDirectory() as path, patch.object(manager, "DB", Path(path, "registry.sqlite3")), \
             patch.object(workspace, "ROOT", path):
            with patch.object(manager, "provision"):
                parent = manager.create(title="Parent")["ok"]
            source = {"type":"agent", "instance":f"a-{parent}", "scope":["basic"]}
            instances, grants, deliveries = {}, set(), []
            delivered = threading.Event()
            delivery_lock = threading.RLock()

            def wake(cid):
                with delivery_lock:
                    manager.drain(cid)

            def framework(op, **request):
                if op == "design_context":
                    return {"ok":{"containers":{}, "runtime":instances.copy()}}
                if op == "instantiate":
                    instances[f'{request["type"]}/{request["instance"]}'] = "running"
                    return {"ok":True}
                return {"error":"unknown_operation"}

            def allow(op, *, parent, to):
                if op != "activity_allow_child" or to not in instances or parent != 101:
                    return {"error":"activity_invalid_parent"}
                grants.add((to, parent))
                return {"ok":True}

            def to_agent(target, request):
                if request["op"] == "history":
                    return {"ok":{"selection":None, "effort":None}}
                if request["op"] == "deliver":
                    reference = request.get("response_parent")
                    deliveries.append((target, request["sender"], request["kind"], request["text"],
                                       reference if (target, reference) in grants else None))
                    delivered.set()
                return {"ok":True}

            with patch.object(manager, "rpc", side_effect=framework), patch.object(manager, "service", side_effect=to_agent), \
                 patch.object(manager, "kick", side_effect=wake), patch.object(agent_tools, "rpc", side_effect=allow), \
                 patch.object(agent_tools, "service", side_effect=lambda target, request, **_: manager.handle(source, request)):
                reply = agent_tools.dispatch("spawn_agent", {"title":"Child", "task":"Inspect"},
                                             102, None, response_event=101)
                self.assertIn("ok", reply)
                self.assertTrue(delivered.wait(3))
                with delivery_lock:
                    self.assertEqual(deliveries, [(manager.agent_name(reply["ok"]), parent, "task", "Inspect", 101)])

    def test_conversation_starts_with_default_title_and_can_be_renamed(self):
        with tempfile.TemporaryDirectory() as path, patch.object(manager,"DB",Path(path,"registry.sqlite3")), patch.object(workspace,"ROOT",path), patch.object(manager,"provision"):
            user = {"type":"dialogue","instance":"default","id":"generation","scope":["admin"]}
            cid = manager.handle(user,{"op":"conversation_create","project":None})["ok"]
            self.assertEqual(manager.get_agent(cid)["title"],f"会話 {cid}")
            agent_source = {"type":"agent","instance":f"a-{cid}","id":"generation","scope":["basic"]}
            self.assertEqual(manager.handle(agent_source,{"op":"suggest_title","title":"自動タイトル"}),{"ok":True})
            self.assertEqual(manager.get_agent(cid)["title"],"自動タイトル")
            self.assertEqual(manager.handle(agent_source,{"op":"suggest_title","title":"別の案"}),{"ok":False})
            self.assertEqual(manager.get_agent(cid)["title"],"自動タイトル")
            self.assertEqual(manager.handle(user,{"op":"conversation_rename","conversation":cid,"title":"  調査メモ  "}),{"ok":True})
            self.assertEqual(manager.get_agent(cid)["title"],"調査メモ")
            self.assertEqual(manager.handle(agent_source,{"op":"suggest_title","title":"上書き"}),{"ok":False})
            self.assertEqual(manager.get_agent(cid)["title"],"調査メモ")
            self.assertEqual(manager.handle(user,{"op":"conversation_rename","conversation":cid,"title":"   "}),{"error":"invalid_title"})

    def test_distribution_checkout_failure_does_not_queue_a_task(self):
        with tempfile.TemporaryDirectory() as path, patch.object(manager,"DB",Path(path,"registry.sqlite3")), patch.object(workspace,"ROOT",path):
            user = {"type":"dialogue","instance":"default","id":"generation","scope":["admin"]}
            with patch.object(manager,"provision"):
                cid = manager.handle(user,{"op":"distribution_merge_create","name":"community","commit":"b"*40})["ok"]
            runtime = {manager.agent_name(cid):"running", manager.shell_name(cid):"running"}
            cfg = {"ok":{"containers":{},"runtime":runtime}}
            with patch.object(manager,"rpc",return_value=cfg), patch.object(manager,"kick"), \
                 patch.object(manager,"service",side_effect=[{"ok":True},{"error":"remote_commit_unavailable"}]):
                manager.provision(cid)
            self.assertEqual(manager.get_agent(cid)["state"],"failed")
            with manager.database() as db:
                self.assertIsNone(db.execute("SELECT message FROM mailbox WHERE target=?",(cid,)).fetchone())

    def test_title_generation_uses_llm_and_falls_back_to_prompt(self):
        requests = []
        def service(target, request, **kwargs):
            requests.append((target, request))
            if request["op"] == "resolve_auxiliary_model":
                return {"ok":{"provider":"cheap","model":"small","context":"route"}}
            if request["op"] == "responses":
                return {"ok":{"text":"  「自動タイトル」  \n説明"}}
            if request["op"] == "suggest_title":
                return {"ok":True}
            raise AssertionError(request)
        with patch.object(agent,"service",side_effect=service), patch.object(agent,"rpc",return_value={"ok":{}}):
            agent.suggest_title("最初の依頼")
        self.assertEqual(requests[-1][1],{"op":"suggest_title","title":"自動タイトル"})
        requests.clear()
        def unavailable(target, request, **kwargs):
            requests.append((target, request))
            return {"error":"credential_not_configured"}
        with patch.object(agent,"service",side_effect=unavailable), patch.object(agent,"rpc",return_value={"ok":{}}):
            agent.suggest_title("最初の依頼\n詳細")
        self.assertEqual(requests[-1][1],{"op":"suggest_title","title":"最初の依頼"})

    def test_dialogue_does_not_forward_auth_or_cancel_on_disconnect(self):
        req={"op":"chat","conversation":1,"text":"hi","session":"credential","sudo":"token"}
        with patch.object(dialogue,"authenticate",return_value={"ok":{"authenticated":True}}), patch.object(dialogue,"service",return_value={"ok":"job"}) as service:
            self.assertEqual(dialogue.handle(req),{"ok":"job"})
            service.assert_called_once_with("agent-manager",{"op":"submit","conversation":1,"text":"hi"})

    def test_agent_sleeps_only_when_quiescent_and_cancels_before_handling_work(self):
        source = {"type": "agent-manager", "instance": "default"}
        state = {"state": "running", "active": "turn"}
        child = {"id": 2, "relation": "child", "state": "waiting"}
        with patch.multiple(agent, SCOPE={"id": 1}, STATE=state, WORK=0, SLEEP_REQUESTED=False), \
             patch.object(agent, "service", return_value={"ok": [child]}), \
             patch.object(agent, "rpc", return_value={"ok": True}) as rpc:
            agent.check_idle()
            state.update(state="idle", active=None)
            agent.check_idle()
            rpc.assert_not_called()
            child["state"] = "idle"
            self.assertTrue(agent.check_idle())
            rpc.assert_called_once_with("sleep")
            rpc.reset_mock()

            def process(request, client):
                rpc.assert_called_once_with("cancel_sleep")
                return {"ok": True}

            with patch.object(agent, "handle_request", side_effect=process):
                self.assertEqual(agent.handle(source, {"op": "submit"}), {"ok": True})

    def test_wait_resumes_on_authenticated_durable_delivery(self):
        with tempfile.TemporaryDirectory() as path, patch.object(conversation,"DATABASE",Path(path,"history.sqlite3")), patch.object(workspace,"ROOT",path), patch.object(agent,"IDENTITY",Path(path,"identity.json")), patch.object(agent,"RUN",Path(path,"run.json")), patch.object(agent,"SCOPE",None), patch.object(agent,"STATE",{"state":"idle","inbox":0,"seen":0,"active":None,"partial":"","activity":""}), patch.object(agent,"TOKEN",None):
            manager_source={"type":"agent-manager","instance":"default","id":"g"}
            scope={"id":1,"default_context":"!messages[1-]\n"}
            workspace.write_file(conversation.context_path(1),scope["default_context"].encode())
            self.assertEqual(agent.handle(manager_source,{"op":"initialize","scope":scope}),{"ok":True})
            def service(target,request,**kwargs):
                if target=="llm":
                    return {"ok":{"provider":"test","model":"m","context":"route"}}
                return {"ok":True}
            runs=[]
            def turn(read_inputs,*args,**kwargs):
                runs.append(read_inputs())
                if len(runs)==1:
                    return {"waiting":{"kind":"message","agents":[]}}
                kwargs["on_event"]({"role":"assistant","content":"done"})
                return {"ok":{"text":"done"}}
            with patch.object(agent,"service",side_effect=service), patch.object(agent,"rpc",return_value={"ok":{}}), patch.object(agent,"dialogue_turn",side_effect=turn):
                self.assertEqual(agent.handle(manager_source,{"op":"submit","text":"start","request_id":"turn"}),{"ok":"turn"})
                with agent.LOCK:
                    self.assertTrue(agent.LOCK.wait_for(lambda:agent.STATE["state"]=="waiting",timeout=3))
                frame={"op":"deliver","delivery_id":1,"sender":2,"kind":"message","text":"continue"}
                self.assertEqual(agent.handle(manager_source,frame),{"ok":True})
                with agent.LOCK:
                    self.assertTrue(agent.LOCK.wait_for(lambda:agent.STATE["state"]=="idle",timeout=3))
                self.assertEqual(agent.handle(manager_source,frame),{"ok":True})
                delivered = [e for e in conversation.history(1) if e.get("delivery_id")==1]
                self.assertEqual(len(delivered),1)
                self.assertEqual(delivered[0]["sender"],2)
                self.assertIn("continue",json.dumps(runs[-1]))

    def test_waiting_for_child_report_keeps_one_response_event_until_completion(self):
        source = {"type": "agent-manager", "instance": "default"}
        state = {"state": "idle", "active": None, "inbox": 0, "seen": 0, "partial": "", "activity": ""}
        events, model_parents, results = [], [], []
        waiting, finished = threading.Event(), threading.Event()

        def core(op, **request):
            if op == "activity":
                event_id = len(events) + 1
                events.append({"id": event_id, **request})
                return {"ok": event_id}
            return {"ok": {}}

        def service(target, request, *, parent=None, **kwargs):
            if target == "llm" and request["op"] == "resolve_model":
                model_parents.append(parent)
                return {"ok": {"provider": "test", "model": "m", "context": "route"}}
            if target == "agent-manager" and request["op"] == "agents":
                return {"ok": [{"id": 2, "relation": "child", "state": "idle"}]}
            if target == "agent-manager" and request["op"] == "report":
                if request["state"] == "waiting":
                    waiting.set()
                if request.get("result") is not None:
                    results.append(request["result"])
                    finished.set()
            return {"ok": True}

        def turn(read_inputs, *args, **kwargs):
            inputs = read_inputs()
            if "child findings" not in json.dumps(inputs):
                return {"waiting": {"kind": "children", "agents": [2]}}
            return {"ok": {"text": "response complete"}}

        with tempfile.TemporaryDirectory() as path, \
             patch.object(conversation, "DATABASE", Path(path, "history.sqlite3")), \
             patch.object(workspace, "ROOT", path), \
             patch.multiple(agent, IDENTITY=Path(path, "identity.json"), RUN=Path(path, "run.json"),
                            SCOPE=None, STATE=state, TOKEN=None), \
             patch.object(agent, "rpc", side_effect=core), patch.object(agent, "service", side_effect=service), \
             patch.object(agent, "dialogue_turn", side_effect=turn):
            scope = {"id": 1, "default_context": "!messages[1-]\n"}
            workspace.write_file(conversation.context_path(1), scope["default_context"].encode())
            self.assertEqual(agent.handle(source, {"op": "initialize", "scope": scope}), {"ok": True})
            self.assertEqual(agent.handle(source, {"op": "deliver", "delivery_id": 1, "sender": 3,
                                                  "kind": "task", "text": "Review the findings"}), {"ok": True})
            self.assertTrue(waiting.wait(3))
            lifecycle = [event for event in events if event["state"] in ("start", "done", "error")]
            self.assertEqual([event["state"] for event in lifecycle], ["start"])
            response = lifecycle[0]["id"]

            self.assertEqual(agent.handle(source, {"op": "deliver", "delivery_id": 2, "sender": 2,
                                                  "kind": "result", "text": "child findings"}), {"ok": True})
            self.assertTrue(finished.wait(3))
            self.assertEqual(results[0].get("ok", {}).get("text"), "response complete")
            self.assertEqual(model_parents, [response, response])
            terminal = [(event["state"], event.get("parent")) for event in events
                        if event["state"] in ("start", "done", "error")]
            self.assertEqual(terminal, [("start", None), ("done", response)])

    def test_nudge_and_tool_dispatch_scope(self):
        with tempfile.TemporaryDirectory() as path, patch.object(conversation,"DATABASE",Path(path,"history.sqlite3")), patch.object(workspace,"ROOT",path):
            cid=conversation.create(initial="!messages[1-]\n!runningSubagents\n")
            route={"provider":"test","model":"m"}
            normal=conversation.context_request(cid,route,"prompt",lambda:"")["input"]
            with_sub=conversation.context_request(cid,route,"prompt",lambda:"Subagents: 2:running")["input"]
            self.assertEqual(with_sub[:-1],normal)
            self.assertEqual(with_sub[-1]["content"],"Subagents: 2:running")
            self.assertEqual(agent_tools.dispatch("agents",{"op":"report"},None,None),{"error":"invalid_tool_arguments"})

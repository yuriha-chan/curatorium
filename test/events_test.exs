defmodule Curatorium.EventsTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Core, Store, Policy}

  test "execution history and cursor reads expose activity details and changes, skipping transport records" do
    db = Store.open(":memory:")
    parent = Store.event(db, "dialogue", "activity", "Respond", "start", nil, nil)
    sent = Store.event(db, "dialogue", "message_sent", nil, "done", parent, "task")
    received = Store.event(db, "task", "message_received", nil, "done", sent, "dialogue")
    details = %{"command" => "printf '%s\n' result"}
    child = Store.event(db, "task", "activity", "Check result", "done", received, nil, nil, metadata: details)
    approved = Store.event(db, "root", "change_approved", nil, "done", nil, "define")
    for _ <- 1..205, do: Store.event(db, "dialogue", "service_connected", nil, "done", parent, "llm")
    [a, b, c] = Store.events(db, nil, 100)["items"]
    assert a["id"] == parent
    assert b["id"] == child
    assert b["parent"] == parent
    assert b["title"] == "Check result"
    assert b["metadata"] == details
    assert c["id"] == approved
    assert [^b, ^c] = Store.events_after(db, parent, 100)
    assert [^b, ^c] = Store.events_after(db, received, 100)
    assert [] = Store.events_after(db, approved, 100)
    :ok = Exqlite.Sqlite3.close(db)
  end

  test "only the parent issuer allows a registered target to attach child activity" do
    db = Store.open(":memory:")
    manifest = %{"kind" => "service", "runtime" => "python", "command" => ["python3"],
      "files" => %{"main.py" => "pass"}, "security" => "Isolated", "network" => false,
      "shared" => false, "endpoint" => nil}
    changes = [
      %{"action" => "define", "manifest" => Map.merge(manifest, %{"name" => "worker", "instantiable" => true})},
      %{"action" => "define", "manifest" => Map.put(manifest, "name", "helper")},
      %{"action" => "define", "manifest" => Map.put(manifest, "name", "observer")},
      %{"action" => "state", "name" => "helper", "running" => true},
      %{"action" => "state", "name" => "observer", "running" => true},
      %{"action" => "privilege", "name" => "observer", "privileges" => ["events:read"]}
    ] ++ for instance <- ~w(w-1 w-2 w-3) do
      %{"action" => "instantiate", "type" => "worker", "instance" => instance}
    end
    {:ok, cfg} = Policy.apply_changes(Policy.empty(), changes)
    s = Curatorium.TestConfig.state(db, cfg, 0)
    call = fn name, request ->
      actor = {name, cfg["containers"][name]["generation"]}
      {:reply, reply, _} = Core.handle_call({:rpc, actor, request}, self(), s)
      reply
    end
    start = %{"op" => "activity", "state" => "start", "title" => "Respond"}
    assert %{"ok" => parent} = call.("worker/w-1", start)
    allow = %{"op" => "activity_allow_child", "parent" => parent, "to" => "helper"}
    assert %{"error" => _} = call.("worker/w-3", allow)
    assert %{"ok" => true} = call.("worker/w-1", allow)
    child = Map.merge(start, %{"parent" => parent, "title" => "Assigned response"})
    assert %{"error" => "activity_invalid_parent"} = call.("worker/w-3", child)
    assert %{"ok" => child_id} = call.("helper", child)
    assert %{"ok" => %{"items" => [
      %{"id" => ^parent, "actor" => "worker/w-1", "state" => "start"},
      %{"id" => ^child_id, "parent" => ^parent, "actor" => "helper", "state" => "start"}
    ]}} = call.("observer", %{"op" => "events_read"})
    :ok = Exqlite.Sqlite3.close(db)
  end

  test "activity permission follows storage through definition updates but not re-creation" do
    db = Store.open(":memory:")
    service = %{"kind" => "service", "runtime" => "python", "command" => ["python3"],
      "files" => %{"main.py" => "pass"}, "security" => "Isolated", "network" => false,
      "shared" => false, "endpoint" => nil}
    root = %{"name" => "root", "kind" => "task", "runtime" => "python",
      "command" => ["python3", "/curatorium/code/main.py"], "files" => %{"main.py" => "pass"},
      "security" => "Isolated", "network" => false, "shared" => false, "endpoint" => "admin"}
    changes = [
      %{"action" => "define", "manifest" => root},
      %{"action" => "state", "name" => "root", "running" => true},
      %{"action" => "privilege", "name" => "root", "privileges" => Policy.privileges()},
      %{"action" => "define", "manifest" => Map.merge(service, %{"name" => "worker", "instantiable" => true})},
      %{"action" => "define", "manifest" => Map.merge(service, %{"name" => "helper", "instantiable" => true})},
      %{"action" => "instantiate", "type" => "worker", "instance" => "w-1"},
      %{"action" => "instantiate", "type" => "helper", "instance" => "h-1"}
    ]
    {:ok, cfg} = Policy.apply_changes(Policy.empty(), changes)
    s = Curatorium.TestConfig.state(db, cfg, 0)
    rpc = fn s, name, request ->
      actor = {name, s.cfg["containers"][name]["generation"]}
      {:reply, reply, next} = Core.handle_call({:rpc, actor, request}, self(), s)
      {reply, next}
    end
    start = %{"op" => "activity", "state" => "start", "title" => "Respond"}
    assert {%{"ok" => parent}, s} = rpc.(s, "worker/w-1", start)
    allow = %{"op" => "activity_allow_child", "parent" => parent, "to" => "helper/h-1"}
    assert {%{"ok" => true}, s} = rpc.(s, "worker/w-1", allow)
    child = Map.merge(start, %{"parent" => parent, "title" => "Assigned response"})
    updated = %{"action" => "define", "manifest" => Map.merge(service, %{"name" => "helper", "instantiable" => true, "files" => %{"main.py" => "pass\n"}})}
    assert {%{"ok" => _}, s} = rpc.(s, "root", %{"op" => "apply_changes", "changes" => [updated], "expected_epoch" => 0})
    assert s.cfg["containers"]["helper/h-1"]["storage"] == cfg["containers"]["helper/h-1"]["storage"]
    assert {%{"ok" => _}, s} = rpc.(s, "helper/h-1", child)
    assert {%{"ok" => _}, s} = rpc.(s, "root", %{"op" => "apply_changes",
      "changes" => [%{"action" => "destroy_instance", "name" => "helper/h-1"}], "expected_epoch" => 1})
    assert {%{"ok" => _}, s} = rpc.(s, "root", %{"op" => "apply_changes",
      "changes" => [%{"action" => "instantiate", "type" => "helper", "instance" => "h-1"}], "expected_epoch" => 2})
    refute s.cfg["containers"]["helper/h-1"]["storage"] == cfg["containers"]["helper/h-1"]["storage"]
    assert {%{"error" => "activity_invalid_parent"}, _} = rpc.(s, "helper/h-1", child)
    :ok = Exqlite.Sqlite3.close(db)
  end

  test "new events do not delete older events" do
    db = Store.open(":memory:")
    parent = Store.event(db, "dialogue", "activity", "Start", "start", nil, nil)
    Store.transaction(db, fn ->
      for _ <- 1..10_001, do: Store.event(db, "dialogue", "service_connected", nil, "done", parent, "llm")
    end)
    child = Store.event(db, "dialogue", "activity", "Finish", "done", parent, nil)
    assert [old, recent] = Store.events(db, nil, 100)["items"]
    assert old["id"] == parent
    assert recent["id"] == child
    assert recent["parent"] == parent
    :ok = Exqlite.Sqlite3.close(db)
  end

  test "event and audit pages use an exclusive cursor and retain all rows" do
    db = Store.open(":memory:")
    for n <- 1..205 do
      Store.event(db, "dialogue", "activity", Integer.to_string(n), "done", nil, nil)
      Store.audit(db, "root", "approved", %{"epoch" => n})
    end
    assert {:ok, 100} = Store.page_limit(nil)
    assert {:ok, 1_000} = Store.page_limit(1_000)
    assert {:error, "invalid_limit"} = Store.page_limit(1_001)
    assert {:error, "invalid_limit"} = Store.page_limit(0)
    page = Store.events(db, nil, 100)
    assert Enum.map(page["items"], & &1["id"]) == Enum.to_list(106..205)
    assert page["next_before"] == 106
    older = Store.events(db, page["next_before"], 100)
    assert Enum.map(older["items"], & &1["id"]) == Enum.to_list(6..105)
    assert %{"next_before" => nil, "items" => oldest} = Store.events(db, older["next_before"], 100)
    assert Enum.map(oldest, & &1["id"]) == Enum.to_list(1..5)
    first = Store.events_after(db, 0, 100)
    assert Enum.map(first, & &1["id"]) == Enum.to_list(1..100)
    assert Enum.map(Store.events_after(db, List.last(first)["id"], 100), & &1["id"]) == Enum.to_list(101..200)
    audit = Store.audit_page(db, nil, 100)
    assert Enum.map(audit["items"], & &1["id"]) == Enum.to_list(205..106//-1)
    assert audit["next_before"] == 106
    assert Enum.map(Store.audit_page(db, audit["next_before"], 1_000)["items"], & &1["id"]) == Enum.to_list(105..1//-1)
    assert [[205]] == Store.query(db, "SELECT count(*) FROM events")
    assert [[205]] == Store.query(db, "SELECT count(*) FROM audit")
    :ok = Exqlite.Sqlite3.close(db)
  end

  test "event reading and streaming privileges are distinct" do
    manifest = %{"name" => "dialogue", "kind" => "task", "runtime" => "python",
      "command" => ["python3", "/curatorium/code/main.py"], "files" => %{"main.py" => "pass"},
      "security" => "Read events.", "network" => false, "shared" => false, "endpoint" => "user"}
    {:ok, cfg} = Policy.apply_change(Policy.empty(), %{"action" => "define", "manifest" => manifest})
    refute Policy.privileged?(cfg, "dialogue", "events:read")
    {:ok, cfg} = Policy.apply_change(cfg, %{"action" => "privilege", "name" => "dialogue", "privileges" => ["events:read"]})
    assert Policy.privileged?(cfg, "dialogue", "events:read")
    refute Policy.privileged?(cfg, "dialogue", "events:stream")
  end
end

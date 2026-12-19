defmodule Curatorium.EventsTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Store, Policy}

  test "execution history and cursor reads show activity and changes, skipping transport records" do
    db = Store.open(":memory:")
    parent = Store.event(db, "dialogue", "activity", "Respond", "start", nil, nil)
    sent = Store.event(db, "dialogue", "message_sent", nil, "done", parent, "task")
    received = Store.event(db, "task", "message_received", nil, "done", sent, "dialogue")
    child = Store.event(db, "task", "activity", "Check result", "done", received, nil)
    approved = Store.event(db, "root", "change_approved", nil, "done", nil, "define")
    for _ <- 1..205, do: Store.event(db, "dialogue", "service_connected", nil, "done", parent, "llm")
    [a, b, c] = Store.events(db, nil)
    assert a["id"] == parent
    assert b["id"] == child
    assert b["parent"] == parent
    assert b["title"] == "Check result"
    assert c["id"] == approved
    assert [^b, ^c] = Store.events(db, parent)
    assert [^b, ^c] = Store.events(db, received)
    assert [] = Store.events(db, approved)
    :ok = Exqlite.Sqlite3.close(db)
  end

  test "new events do not delete older events" do
    db = Store.open(":memory:")
    parent = Store.event(db, "dialogue", "activity", "Start", "start", nil, nil)
    Store.transaction(db, fn ->
      for _ <- 1..10_001, do: Store.event(db, "dialogue", "service_connected", nil, "done", parent, "llm")
    end)
    child = Store.event(db, "dialogue", "activity", "Finish", "done", parent, nil)
    assert [old, recent] = Store.events(db, nil)
    assert old["id"] == parent
    assert recent["id"] == child
    assert recent["parent"] == parent
    :ok = Exqlite.Sqlite3.close(db)
  end

  test "event reading and streaming privileges are distinct" do
    manifest = %{"name" => "dialogue", "kind" => "task", "image" => "sha256:" <> String.duplicate("a", 64),
      "command" => ["python3", "/curatorium/code/main.py"], "files" => %{"main.py" => "pass"},
      "security" => "Read events.", "network" => false, "shared" => false, "endpoint" => "user"}
    {:ok, cfg} = Policy.apply_change(Policy.empty(), %{"action" => "define", "manifest" => manifest})
    refute Policy.privileged?(cfg, "dialogue", "events:read")
    {:ok, cfg} = Policy.apply_change(cfg, %{"action" => "privilege", "name" => "dialogue", "privileges" => ["events:read"]})
    assert Policy.privileged?(cfg, "dialogue", "events:read")
    refute Policy.privileged?(cfg, "dialogue", "events:stream")
  end
end

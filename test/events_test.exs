defmodule Curatorium.EventsTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Store, Policy}

  test "activity and connection records retain their parent and support cursor reads" do
    db = Store.open(":memory:")
    parent = Store.event(db, "dialogue", "activity", "Respond", "start", nil, nil)
    child = Store.event(db, "dialogue", "service_connected", nil, "done", parent, "llm")
    [a, b] = Store.events(db, nil)
    assert a["title"] == "Respond"
    assert b["parent"] == parent
    assert b["id"] == child
    assert [^b] = Store.events(db, parent)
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

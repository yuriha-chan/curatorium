defmodule Curatorium.RollbackTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Core, Policy, Store}

  defp define(cfg, name, kind, endpoint \\ nil) do
    manifest = %{"name" => name, "kind" => kind, "image" => "sha256:" <> String.duplicate("a", 64),
      "command" => ["python3", "/curatorium/code/main.py"], "files" => %{"main.py" => "print('ok')"},
      "security" => "Isolated.", "network" => false, "shared" => false, "endpoint" => endpoint}
    change(cfg, %{"action" => "define", "manifest" => manifest})
    |> change(%{"action" => "state", "name" => name, "running" => true})
  end

  defp change(cfg, change) do
    {:ok, cfg} = Policy.apply_change(cfg, change)
    cfg
  end

  defp rpc(state, name, request) do
    actor = {name, state.cfg["containers"][name]["generation"]}
    Core.handle_call({:rpc, actor, request}, self(), state)
  end

  test "root restores a committed task revision without a proposal or LLM review" do
    path = Path.join(System.tmp_dir!(), "curatorium-rollback-" <> Policy.token() <> ".sqlite3")
    on_exit(fn -> for suffix <- ["", "-wal", "-shm"], do: File.rm(path <> suffix) end)
    db = Store.open(path)
    cfg = Policy.empty()
      |> define("root", "task", "admin")
      |> define("dialogue", "task", "user")
      |> define("storage", "service")
      |> define("other", "task")
      |> change(%{"action" => "privilege", "name" => "root", "privileges" => Policy.privileges()})
      |> change(%{"action" => "privilege", "name" => "dialogue", "privileges" => ["events:read"]})
      |> change(%{"action" => "access", "from" => "dialogue", "to" => "storage", "allow" => true})
      |> change(%{"action" => "message_access", "from" => "other", "to" => "dialogue", "allow" => true})
    expected = Policy.task_snapshot(cfg, "dialogue")
    Store.transaction(db, fn ->
      Store.query(db, "INSERT INTO config VALUES(1,0,?)", [Jason.encode!(cfg)])
      Store.record_task_revisions(db, 0, cfg)
    end)
    broken = put_in(expected["manifest"], ["files", "main.py"], "raise RuntimeError('broken')")
    cfg = cfg
      |> change(%{"action" => "define", "manifest" => broken})
      |> change(%{"action" => "state", "name" => "dialogue", "running" => false})
      |> change(%{"action" => "privilege", "name" => "dialogue", "privileges" => ["propose:define"]})
      |> change(%{"action" => "access", "from" => "dialogue", "to" => "storage", "allow" => false})
      |> change(%{"action" => "message_access", "from" => "other", "to" => "dialogue", "allow" => false})
      |> change(%{"action" => "access", "from" => "other", "to" => "storage", "allow" => true})
    Store.transaction(db, fn ->
      Store.query(db, "UPDATE config SET epoch=1,document=? WHERE id=1", [Jason.encode!(cfg)])
      Store.record_task_revisions(db, 1, cfg)
      Store.query(db, "INSERT INTO proposals(id,epoch,actor,change,status,created,title,actor_storage) VALUES(?,?,?,?,?,?,?,?)",
        ["pending", 1, "root", "[]", "pending", 0, "Invalid change", cfg["containers"]["root"]["storage"]])
    end)
    :ok = Exqlite.Sqlite3.close(db)
    db = Store.open(path)
    state = %{db: db, epoch: 1, cfg: cfg, offers: %{}, relays: %{}, runtime: %{status: %{}}}
    request = %{"op" => "rollback_task", "name" => "dialogue", "revision" => 0, "expected_epoch" => 1}
    assert {:reply, %{"error" => "denied"}, ^state} = rpc(state, "other", request)
    assert {:reply, %{"error" => "stale_rollback_preview"}, ^state} =
      rpc(state, "root", %{request | "expected_epoch" => 0})
    assert {:reply, %{"ok" => %{"snapshot" => ^expected, "current_epoch" => 1}}, ^state} =
      rpc(state, "root", %{"op" => "task_revision", "name" => "dialogue", "revision" => 0})
    assert {:reply, %{"ok" => %{"epoch" => 2, "runtime" => "reconciling"}}, restored} = rpc(state, "root", request)
    assert Policy.task_snapshot(restored.cfg, "dialogue") == expected
    assert restored.cfg["containers"]["dialogue"]["generation"] != cfg["containers"]["dialogue"]["generation"]
    assert restored.cfg["containers"]["other"] == cfg["containers"]["other"]
    assert ["other", "storage"] in restored.cfg["access"]
    assert [[2]] == Store.query(db, "SELECT epoch FROM config")
    assert [["stale"]] == Store.query(db, "SELECT status FROM proposals WHERE id='pending'")
    assert [["task_rolled_back"]] == Store.query(db, "SELECT event FROM audit")
    assert %{"snapshot" => ^expected} = Store.task_revision(db, "dialogue", 2)
    assert_receive :reconcile
    :ok = Exqlite.Sqlite3.close(db)
  end
end

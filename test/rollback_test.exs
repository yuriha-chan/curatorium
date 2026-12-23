defmodule Curatorium.RollbackTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Core, Policy, Store}

  defp define(cfg, name, kind, endpoint \\ nil) do
    manifest = %{"name" => name, "kind" => kind, "runtime" => "python",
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
      :ok
    end)
    original = Curatorium.TestConfig.state(db,cfg,0)
    Store.record_task_revisions(db,0,cfg,original.repo,original.head)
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
      :ok

    end)
    :ok = Exqlite.Sqlite3.close(db)
    db = Store.open(path)
    head = Curatorium.ConfigGit.commit(original.repo,Curatorium.Snapshot.files(cfg),[original.head],"broken")
    Store.query(db,"UPDATE config_head SET commit_hash=? WHERE id=1",[head])
    Store.record_task_revisions(db,1,cfg,original.repo,head,original.cfg)
    state = %{original|db: db,cfg: cfg,epoch: 1,head: head}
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
    assert ["other", "storage", ["basic"]] in restored.cfg["access"]
    assert [[2]] == Store.query(db, "SELECT epoch FROM config")
    assert [["task_rolled_back"]] == Store.query(db, "SELECT event FROM audit WHERE event='task_rolled_back'")
    assert %{"snapshot" => ^expected} = Store.task_revision(db, restored.repo, "dialogue", 2)
    assert_receive :reconcile
    :ok = Exqlite.Sqlite3.close(db)
  end
end

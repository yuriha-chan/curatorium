defmodule Curatorium.RuntimeTest do
  use ExUnit.Case, async: false
  alias Curatorium.{Core, Policy, Runtime, Store}

  test "Core persists instance cleanup and processes commits while runtime is busy" do
    path = Path.join(System.tmp_dir!(), "curatorium-core-" <> Policy.token())
    File.mkdir_p!(path)
    File.write!(Path.join(path,"runtimes.json"),Jason.encode!(%{"python"=>"sha256:"<>String.duplicate("a",64)}))
    previous = System.get_env("CURATORIUM_DATA")
    System.put_env("CURATORIUM_DATA", path)

    cfg = Map.put(Policy.empty(), "instance", "test")
    manifest = %{"name" => "root", "kind" => "task", "runtime" => "python",
      "command" => ["python3"], "files" => %{"main.py" => "pass"}, "security" => "Admin",
      "network" => false, "shared" => false, "endpoint" => "admin"}
    {:ok, cfg} = Policy.apply_changes(cfg, [
      %{"action" => "define", "manifest" => manifest},
      %{"action" => "state", "name" => "root", "running" => true},
      %{"action" => "privilege", "name" => "root", "privileges" => Policy.privileges()}
    ])
    shell = Map.merge(manifest, %{"name" => "shell", "kind" => "service", "endpoint" => nil, "instantiable" => true})
    {:ok, cfg} = Policy.apply_change(cfg, %{"action" => "define", "manifest" => shell})
    storage = cfg["containers"]["shell"]["storage"]
    {:ok, cfg} = Policy.apply_changes(cfg, [
      %{"action" => "instantiate", "type" => "shell", "instance" => "context"},
      %{"action" => "instantiate", "type" => "shell", "instance" => "workspace"},
      %{"action" => "destroy_instance", "name" => "shell"}
    ])
    db = Store.open(Path.join(path, "curatorium.sqlite3"))
    Store.query(db, "INSERT INTO config VALUES(1,0,?)", [Jason.encode!(cfg)])
    :ok = Exqlite.Sqlite3.close(db)
    Process.register(self(), Runtime)

    try do
      {:ok, core} = Core.start_link(nil)
      try do
        assert_receive {:"$gen_cast", {:reconcile, ^core, {0, nil}, %{"build_results" => %{}} = current}}, 1_000
        actor = {"root", current["containers"]["root"]["generation"]}
        call = fn request -> GenServer.call(core, {:rpc, actor, request}) end
        assert %{"ok" => %{"epoch" => 0}} = call.(%{"op" => "status"})
        before = :sys.get_state(core)
        assert Map.has_key?(before.cfg["retired"], storage)
        send(core, {:instance_removed, 0, storage, :ok})
        after_removal = :sys.get_state(core)
        expected_cfg = Map.update!(before.cfg, "retired", &Map.delete(&1, storage))
        assert after_removal.cfg == expected_cfg
        assert after_removal.head == before.head
        assert after_removal.epoch == before.epoch
        assert [[0, document]] = Store.query(after_removal.db, "SELECT epoch, document FROM config WHERE id=1")
        assert Jason.decode!(document) == expected_cfg
        assert %{"ok" => %{"epoch" => 0}} = call.(%{"op" => "status"})
        for epoch <- 0..1 do
          assert %{"ok" => %{"epoch" => next}} = call.(%{"op" => "apply_changes",
            "changes" => [%{"action" => "scheduler", "settings" => nil}], "expected_epoch" => epoch})
          assert next == epoch + 1
        end
        assert %{"ok" => %{"epoch" => 2}} = call.(%{"op" => "status"})
        assert %{"error" => "invalid_limit"} = call.(%{"op" => "events_read", "limit" => 1_001})
        assert %{"error" => "invalid_cursor"} = call.(%{"op" => "events_stream", "after" => -1})
        assert %{"ok" => %{"items" => [_], "next_before" => before}} = call.(%{"op" => "audit", "limit" => 1})
        assert is_integer(before)
        assert %{"ok" => %{"items" => [_], "next_before" => nil}} = call.(%{"op" => "audit", "before" => before})

        refute GenServer.call(core, {:runtime_current, {0, nil}})
        refute_received {:"$gen_cast", _}

        send(core, {:runtime_status, {0, nil}, "root", "stopped"})
        assert %{"ok" => %{"runtime" => %{"root" => "reconciling"}}} = call.(%{"op" => "status"})
        send(core, {:runtime_finished, {0, nil}})
        assert_receive {:"$gen_cast", {:reconcile, ^core, {2, nil}, _}}, 1_000
        assert GenServer.call(core, {:runtime_current, {2, nil}})
        send(core, {:runtime_status, {2, nil}, "root", "running"})
        send(core, {:runtime_finished, {2, nil}})
        assert %{"ok" => %{"runtime" => %{"root" => "running"}}} = call.(%{"op" => "status"})
      after
        GenServer.stop(core)
      end
    after
      Process.unregister(Runtime)
      if previous, do: System.put_env("CURATORIUM_DATA", previous), else: System.delete_env("CURATORIUM_DATA")
      File.rm_rf!(path)
    end
  end
end

defmodule Curatorium.ApprovalTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Core, Policy, Store}

  defp change(cfg, change) do
    {:ok, cfg} = Policy.apply_change(cfg, change)
    cfg
  end

  defp task(cfg, name, endpoint) do
    manifest = %{"name" => name, "kind" => "task", "image" => "sha256:" <> String.duplicate("a", 64),
      "command" => ["python3", "/curatorium/code/main.py"], "files" => %{"main.py" => "pass"},
      "security" => "Isolated.", "network" => false, "shared" => false, "endpoint" => endpoint}
    cfg
    |> change(%{"action" => "define", "manifest" => manifest})
    |> change(%{"action" => "state", "name" => name, "running" => true})
  end

  defp rpc(state, name, request) do
    actor = {name, state.cfg["containers"][name]["generation"]}
    Core.handle_call({:rpc, actor, request}, self(), state)
  end

  test "a current reviewed proposal can be approved immediately by root" do
    db = Store.open(":memory:")
    cfg = Policy.empty()
      |> task("root", "admin")
      |> task("dialogue", "user")
      |> change(%{"action" => "privilege", "name" => "root", "privileges" => Policy.privileges()})
      |> change(%{"action" => "privilege", "name" => "dialogue", "privileges" => ["propose:state"]})
    Store.transaction(db, fn ->
      Store.query(db, "INSERT INTO config VALUES(1,0,?)", [Jason.encode!(cfg)])
      Store.record_task_revisions(db, 0, cfg)
    end)
    state = %{db: db, epoch: 0, cfg: cfg, offers: %{}, relays: %{}, runtime: %{status: %{}}}
    assert {:reply, %{"ok" => id}, ^state} = rpc(state, "dialogue", %{"op" => "propose",
      "change" => %{"action" => "state", "name" => "dialogue", "running" => false}})
    request = %{"op" => "decide", "id" => id, "approve" => true, "review_digest" => ""}
    assert {:reply, %{"error" => "decision_denied"}, ^state} = rpc(state, "root", request)
    review = "The proposed stop leaves the root task running."
    assert {:reply, %{"ok" => true}, ^state} =
      rpc(state, "root", %{"op" => "record_review", "id" => id, "review" => review})
    digest = Base.encode16(:crypto.hash(:sha256, review), case: :lower)
    assert {:reply, %{"error" => "decision_denied"}, ^state} = rpc(state, "root", request)
    request = %{request | "review_digest" => digest}
    assert {:reply, %{"error" => "decision_denied"}, ^state} = rpc(state, "dialogue", request)
    [[created]] = Store.query(db, "SELECT created FROM proposals WHERE id=?", [id])
    assert System.system_time(:second) - created < 30
    assert {:reply, %{"ok" => %{"epoch" => 1}}, updated} = rpc(state, "root", request)
    assert updated.cfg["containers"]["dialogue"]["running"] == false
    assert [["approved"]] == Store.query(db, "SELECT status FROM proposals WHERE id=?", [id])
    assert_receive :reconcile
    :ok = Exqlite.Sqlite3.close(db)
  end
end

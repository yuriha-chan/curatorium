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

  test "state-only approval, atomic mixed proposals, direct root changes and review rebasing" do
    db = Store.open(":memory:")
    cfg = Policy.empty()
      |> task("root", "admin")
      |> task("dialogue", "user")
      |> task("worker", nil)
      |> change(%{"action" => "privilege", "name" => "root", "privileges" => Policy.privileges()})
      |> change(%{"action" => "privilege", "name" => "dialogue", "privileges" => ["propose:state", "propose:privilege"]})
    Store.transaction(db, fn ->
      Store.query(db, "INSERT INTO config VALUES(1,0,?)", [Jason.encode!(cfg)])
      Store.record_task_revisions(db, 0, cfg)
    end)
    state = %{db: db, epoch: 0, cfg: cfg, offers: %{}, relays: %{}, runtime: %{status: %{}}}
    stop = %{"action" => "state", "name" => "worker", "running" => false}
    privileges = %{"action" => "privilege", "name" => "worker", "privileges" => ["events:read"]}
    assert {:reply, %{"ok" => id}, ^state} = rpc(state, "dialogue", %{"op" => "propose", "changes" => [stop, privileges], "title" => "Update worker"})
    assert {:reply, %{"ok" => state_id}, ^state} = rpc(state, "dialogue", %{"op" => "propose", "changes" => [stop], "title" => "Stop worker"})
    assert {:reply, %{"error" => "decision_denied"}, ^state} =
      rpc(state, "root", %{"op" => "decide", "id" => id, "approve" => true, "expected_epoch" => 0})
    review = "Review of combined changes"
    assert {:reply, %{"ok" => single_id}, ^state} = rpc(state, "dialogue", %{"op" => "propose", "changes" => [privileges]})
    assert {:reply, %{"error" => "denied"}, ^state} =
      rpc(state, "root", %{"op" => "record_review", "id" => single_id, "review" => review})
    assert {:reply, %{"error" => "proposal_denied"}, ^state} = rpc(state, "dialogue", %{"op" => "propose", "change" => privileges})
    assert {:reply, %{"error" => "denied"}, ^state} =
      rpc(state, "root", %{"op" => "record_review", "id" => id, "review" => review})
    assert {:reply, %{"ok" => true}, ^state} =
      rpc(state, "root", %{"op" => "record_review", "id" => id, "review" => review, "epoch" => 0})
    assert {:reply, %{"ok" => %{"epoch" => 1}}, updated} =
      rpc(state, "root", %{"op" => "decide", "id" => state_id, "approve" => true, "expected_epoch" => 0})
    assert {:reply, %{"error" => "denied"}, ^updated} =
      rpc(updated, "root", %{"op" => "record_review", "id" => single_id, "review" => review})
    assert not updated.cfg["containers"]["worker"]["running"]
    assert_receive :reconcile
    assert {:reply, %{"ok" => %{"review" => nil, "epoch" => 1, "status" => "pending"}}, ^updated} =
      rpc(updated, "dialogue", %{"op" => "proposal_review", "id" => id})
    assert {:reply, %{"error" => "denied"}, ^updated} =
      rpc(updated, "root", %{"op" => "record_review", "id" => id, "review" => review, "epoch" => 0})
    assert {:reply, %{"ok" => true}, ^updated} =
      rpc(updated, "root", %{"op" => "record_review", "id" => id, "review" => review, "epoch" => 1})
    digest = Base.encode16(:crypto.hash(:sha256, review), case: :lower)
    approval = %{"op" => "decide", "id" => id, "approve" => true, "expected_epoch" => 1, "review_digest" => digest}
    assert {:reply, %{"error" => "decision_denied"}, ^updated} = rpc(updated, "dialogue", approval)
    assert {:reply, %{"ok" => %{"epoch" => 2}}, applied} = rpc(updated, "root", approval)
    assert applied.cfg["privileges"]["worker"] == ["events:read"]
    assert_receive :reconcile
    direct = %{"op" => "apply_changes", "changes" => [%{stop | "running" => true}, %{privileges | "privileges" => []}], "expected_epoch" => 2}
    assert {:reply, %{"error" => "direct_change_denied_or_stale"}, ^applied} = rpc(applied, "dialogue", direct)
    assert {:reply, %{"ok" => %{"epoch" => 3}}, final} = rpc(applied, "root", direct)
    assert final.cfg["containers"]["worker"]["running"]
    assert final.cfg["privileges"]["worker"] == []
    assert {:reply, %{"ok" => final_id}, ^final} = rpc(final, "root", %{"op" => "propose", "changes" => [privileges]})
    assert {:reply, %{"ok" => true}, ^final} =
      rpc(final, "root", %{"op" => "record_review", "id" => final_id, "review" => review, "epoch" => 3})
    assert_receive :reconcile
    assert [["applied_directly"]] == Store.query(db, "SELECT event FROM audit WHERE event='applied_directly'")
    single_approval = %{"op" => "decide", "id" => final_id, "approve" => true, "review_digest" => digest}
    assert {:reply, %{"error" => "decision_denied"}, ^final} = rpc(final, "root", single_approval)
    assert {:reply, %{"ok" => %{"epoch" => 4}}, _} = rpc(final, "root", Map.put(single_approval, "expected_epoch", 3))
    assert_receive :reconcile
    :ok = Exqlite.Sqlite3.close(db)
  end
end

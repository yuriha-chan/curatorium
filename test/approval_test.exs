defmodule Curatorium.ApprovalTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Core, Policy, Store}

  defp change(cfg, change) do
    {:ok, cfg} = Policy.apply_change(cfg, change)
    cfg
  end

  defp task(cfg, name, endpoint) do
    manifest = %{"name" => name, "kind" => "task", "runtime" => "python",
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

  defp call(s,name,request) do
    {:reply, reply, next} = rpc(s,name,request)
    {reply,next}
  end

  defp approve(s,id,commit,review) do
    digest = if review, do: Base.encode16(:crypto.hash(:sha256,review),case: :lower)
    call(s,"root",%{"op"=>"decide","id"=>id,"commit"=>commit,"approve"=>true,"expected_epoch"=>s.epoch,"review_digest"=>digest})
  end

  test "an administration update rejects competing commits and can be retried after recovery" do
    db = Store.open(":memory:")
    cfg = Policy.empty() |> task("root", "admin") |> task("worker", nil)
    cfg = Map.put(cfg, "runtime_bindings", %{"python" => "sha256:" <> String.duplicate("a", 64)})
    auth = Map.merge(cfg["types"]["root"]["manifest"], %{"name" => "auth", "kind" => "service", "endpoint" => "auth"})
    cfg = cfg
      |> change(%{"action" => "define", "manifest" => auth})
      |> change(%{"action" => "state", "name" => "auth", "running" => true})
      |> change(%{"action" => "access", "from" => "root", "to" => "auth", "allow" => true})
      |> change(%{"action" => "privilege", "name" => "root", "privileges" => Policy.privileges()})
      |> change(%{"action" => "privilege", "name" => "worker", "privileges" => ["events:read"]})
    Store.query(db, "INSERT INTO config VALUES(1,0,?)", [Jason.encode!(cfg)])
    s = Curatorium.TestConfig.state(db, cfg, 0) |> Map.put(:build_results, %{})
    root = put_in(cfg["types"]["root"]["manifest"], ["files", "main.py"], "print(1)")
    changes = [%{"action" => "define", "manifest" => root},
      %{"action" => "privilege", "name" => "worker", "privileges" => []}]
    assert {%{"ok" => id}, ^s} = call(s, "root", %{"op" => "propose", "changes" => changes})
    assert {%{"ok" => %{"commit" => candidate}}, ^s} = call(s, "root", %{"op" => "proposal", "id" => id})
    assert {%{"ok" => true}, ^s} = call(s, "root", %{"op" => "record_review", "id" => id,
      "commit" => candidate, "epoch" => 0, "review" => "review"})
    assert {%{"ok" => %{"epoch" => 1}}, applying} = approve(s, id, candidate, "review")
    assert [[marker]] = Store.query(db, "SELECT document FROM admin_update WHERE id=1")
    assert Jason.decode!(marker)["before"] == cfg
    assert {:reply, %{"error" => "inactive_identity"}, ^applying} = Core.handle_call(
      {:rpc, {"root", cfg["containers"]["root"]["generation"]}, %{"op" => "status"}}, self(), applying)
    request = %{"op" => "apply_changes", "changes" => [%{"action" => "scheduler", "settings" => nil}], "expected_epoch" => 1}
    assert {%{"error" => "configuration_update_in_progress"}, ^applying} = call(applying, "root", request)

    expired = put_in(applying.admin_update["deadline"], 0)
    assert {:noreply, recovering} = Core.handle_info({:admin_readiness, {1, nil}, {:error, "podman_remove_failed"}}, expired)
    assert recovering.epoch == 2
    assert Curatorium.ConfigGit.read(s.repo, recovering.head) == Curatorium.Snapshot.files(cfg)
    assert recovering.cfg["privileges"]["worker"] == ["events:read"]
    assert recovering.cfg["containers"]["root"]["generation"] not in
      [cfg["containers"]["root"]["generation"], applying.cfg["containers"]["root"]["generation"]]
    assert {%{"error" => "configuration_update_in_progress"}, ^recovering} =
      call(recovering, "root", Map.put(request, "expected_epoch", 2))
    assert {:noreply, ^recovering} = Core.handle_info({:admin_readiness, {1, nil}, :ok}, recovering)
    assert {:noreply, ready} = Core.handle_info({:admin_readiness, {2, nil}, :ok}, recovering)
    assert ready.admin_update == nil
    assert [] = Store.query(db, "SELECT document FROM admin_update")
    assert [%{"detail" => %{"reason" => "podman_remove_failed", "failed_head" => ^candidate}}] =
      Store.audit_page(db, nil, 20)["items"] |> Enum.filter(&(&1["event"] == "admin_update_reverted"))

    assert {%{"ok" => ^id}, ^ready} = call(ready, "root", %{"op" => "merge_proposal", "id" => id, "commit" => candidate})
    assert {%{"ok" => %{"status" => "pending", "stale" => false, "commit" => rebased}}, ^ready} =
      call(ready, "root", %{"op" => "proposal", "id" => id})
    assert {%{"ok" => true}, ^ready} = call(ready, "root", %{"op" => "record_review", "id" => id,
      "commit" => rebased, "epoch" => 2, "review" => "review again"})
    assert {%{"ok" => %{"epoch" => 3}}, retry} = approve(ready, id, rebased, "review again")
    assert {:noreply, applied} = Core.handle_info({:admin_readiness, {3, nil}, :ok}, retry)
    assert applied.admin_update == nil
    refute Policy.privileged?(applied.cfg, "worker", "events:read")
  end

  test "Git candidates, exact review, state-only approval and three-way semantic merge in a thread" do
    db = Store.open(":memory:")
    cfg = Policy.empty()
      |> task("root", "admin")
      |> task("dialogue", "user")
      |> task("worker", nil)
      |> change(%{"action"=>"privilege","name"=>"root","privileges"=>Policy.privileges()})
      |> change(%{"action"=>"privilege","name"=>"dialogue","privileges"=>~w(propose:define propose:state propose:privilege discussion:comment discussion:amend inspect:design)})
    Store.query(db,"INSERT INTO config VALUES(1,0,?)",[Jason.encode!(cfg)])
    s = Curatorium.TestConfig.state(db,cfg,0)
    privilege = fn p -> %{"action"=>"privilege","name"=>"worker","privileges"=>p} end
    assert {%{"ok"=>id},^s} = call(s,"dialogue",%{"op"=>"propose","changes"=>[privilege.(["events:read"])],"title"=>"read"})
    assert {%{"ok"=>%{"commit"=>candidate}},^s} = call(s,"root",%{"op"=>"proposal","id"=>id})
    assert {%{"error"=>"decision_denied"},^s} = approve(s,id,candidate,nil)
    assert {%{"ok"=>%{"changes"=>[%{"action"=>"privilege"}],"review"=>nil}},^s} =
      call(s,"dialogue",%{"op"=>"proposal_review","id"=>id})
    assert {%{"ok"=>true},^s} = call(s,"root",%{"op"=>"record_review","id"=>id,"commit"=>candidate,"epoch"=>0,"review"=>"review"})
    assert {%{"ok"=>%{"review"=>"review"}},^s} =
      call(s,"dialogue",%{"op"=>"proposal_review","id"=>id})
    assert {%{"ok"=>true},^s} = call(s,"dialogue",%{"op"=>"thread_comment","id"=>id,"body"=>"comment"})
    assert {%{"ok"=>%{"epoch"=>1}},s1} = call(s,"root",%{"op"=>"apply_changes","changes"=>[privilege.(["events:stream"])],"expected_epoch"=>0})
    assert {%{"error"=>"decision_denied"},^s1} = approve(s1,id,candidate,"review")
    assert {%{"ok"=>^id},^s1} = call(s1,"dialogue",%{"op"=>"merge_proposal","id"=>id,"commit"=>candidate})
    assert {%{"ok"=>%{"commit"=>merged,"versions"=>[_,_],"review"=>nil,"comments"=>[_|_]}},^s1} = call(s1,"root",%{"op"=>"proposal","id"=>id})
    assert Curatorium.ConfigGit.parents(s1.repo,merged) == [s1.head,candidate]
    assert {%{"ok"=>true},^s1} = call(s1,"root",%{"op"=>"record_review","id"=>id,"commit"=>merged,"epoch"=>1,"review"=>"merged review"})
    assert {%{"error"=>"decision_denied"},^s1} = approve(s1,id,merged,"review")
    assert {%{"ok"=>%{"epoch"=>2}},s2} = approve(s1,id,merged,"merged review")
    assert Enum.sort(s2.cfg["privileges"]["worker"]) == ~w(events:read events:stream)
    assert s2.head == merged
    assert Curatorium.ConfigGit.read(s2.repo,s2.head) == Curatorium.Snapshot.files(s2.cfg)
    assert {%{"ok"=>stop},^s2} = call(s2,"dialogue",%{"op"=>"propose","changes"=>[%{"action"=>"state","name"=>"worker","running"=>false}]})
    assert {%{"ok"=>%{"commit"=>stop_commit,"review_required"=>false}},^s2} = call(s2,"root",%{"op"=>"proposal","id"=>stop})
    assert {%{"ok"=>%{"epoch"=>3}},s3} = approve(s2,stop,stop_commit,nil)
    assert s3.head==s2.head
    refute s3.cfg["containers"]["worker"]["running"]
    assert {%{"ok" => %{"manifest" => %{"files" => %{"main.py" => "pass"}}}}, ^s3} =
      call(s3, "dialogue", %{"op" => "design_definition", "name" => "root"})
    manifest = put_in(s3.cfg["types"]["root"]["manifest"], ["files","main.py"], "print(1)")
    assert {%{"ok"=>definition_id},^s3} =
      call(s3,"dialogue",%{"op"=>"propose","changes"=>[%{"action"=>"define","manifest"=>manifest}]})
    assert {%{"ok"=>%{"changes"=>[%{"manifest"=>protected}]}},^s3} =
      call(s3,"dialogue",%{"op"=>"proposal_review","id"=>definition_id})
    assert protected["files"] == %{"main.py" => "print(1)"}
    assert {%{"ok"=>%{"changes"=>[%{"manifest"=>%{"files"=>%{"main.py"=>"print(1)"}}}]}},^s3} =
      call(s3,"root",%{"op"=>"proposal_review","id"=>definition_id})
    Exqlite.Sqlite3.close(db)
  end
end

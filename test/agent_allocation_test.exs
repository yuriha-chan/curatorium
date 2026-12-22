defmodule Curatorium.AgentAllocationTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Policy,Store,Snapshot}
  test "instance allocations are narrowed from approved directories and stay outside Git" do
    manifest = %{"name"=>"shell","kind"=>"service","runtime"=>"python","command"=>["python3"],"files"=>%{"main.py"=>"pass"},
      "security"=>"shell","network"=>false,"shared"=>false,"endpoint"=>nil,"instantiable"=>true,
      "workspace_allocatable"=>%{"project"=>"rw","conversation"=>"rw","attachment"=>"ro"}}
    {:ok,cfg} = Policy.apply_change(Policy.empty(),%{"action"=>"define","manifest"=>manifest})
    change = %{"action"=>"instantiate","type"=>"shell","instance"=>"a-1","title"=>"Shell: Research",
      "workspace"=>%{"project/project-a"=>"rw","conversation/1"=>"rw","attachment/1"=>"ro"}}
    {:ok,next} = Policy.apply_change(cfg,change)
    definition = Policy.container(next,"shell/a-1")
    assert Policy.workspace_mounts(definition) == change["workspace"]
    assert Policy.instance_title(definition) == "Shell: Research"
    assert Snapshot.files(cfg) == Snapshot.files(next)
    for mounts <- [%{"projects/project-a"=>"rw"}, %{"attachment/1"=>"rw"}, %{"project/../context"=>"rw"}, %{"project"=>"rw","project/a"=>"ro"}] do
      assert {:error,"invalid_instance"} = Policy.apply_change(cfg,%{change | "workspace"=>mounts})
    end
    {:ok,ordinary} = Policy.apply_change(cfg,Map.drop(change,["workspace"]))
    assert Policy.workspace_mounts(Policy.container(ordinary,"shell/a-1")) == %{}
    narrowed = put_in(manifest["workspace_allocatable"],%{"conversation"=>"rw"})
    {:ok,changed} = Policy.apply_change(next,%{"action"=>"define","manifest"=>narrowed})
    assert Policy.workspace_mounts(Policy.container(changed,"shell/a-1")) == %{"conversation/1"=>"rw"}
  end

  test "the historical event retains the title independently of the instance lifecycle" do
    db = Store.open(":memory:")
    Store.event(db,"shell/a-1","activity","Compile","done",nil,nil,"Shell: Research")
    assert [%{"actor"=>"shell/a-1","actor_title"=>"Shell: Research","title"=>"Compile"}] = Store.events_after(db,0,100)
    :ok = Exqlite.Sqlite3.close(db)
  end
end

defmodule Curatorium.SubtypeAuthorizationTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Core, Policy, Store}

  defp change(cfg, change) do
    {:ok, next} = Policy.apply_change(cfg, change)
    next
  end

  defp call(s, request) do
    actor = {"worker", s.cfg["containers"]["worker"]["generation"]}
    {:reply, reply, next} = Core.handle_call({:rpc, actor, request}, self(), s)
    {reply, next}
  end

  test "subtype deletion requires authorization for removal of its ACL denies" do
    db = Store.open(":memory:")
    on_exit(fn -> Exqlite.Sqlite3.close(db) end)
    manifest = %{"name" => "worker", "kind" => "service", "runtime" => "python",
      "command" => ["python3"], "files" => %{"main.py" => "pass"},
      "security" => "Isolation", "network" => false, "shared" => false,
      "endpoint" => nil, "instantiable" => true}
    cfg =
      Policy.empty()
      |> change(%{"action" => "define", "manifest" => manifest})
      |> change(%{"action" => "state", "name" => "worker", "running" => true})
      |> change(%{"action" => "privilege", "name" => "worker",
        "privileges" => ["propose:destroy_subtype"]})
      |> change(%{"action" => "define_subtype", "type" => "worker", "name" => "restricted",
        "security" => "Additional isolation"})
      |> change(%{"action" => "instance_access", "from" => %{"type" => "worker"},
        "to" => %{"type" => "worker", "subtype" => "restricted"}, "allow" => false})
    s = Curatorium.TestConfig.state(db, cfg, 0)
    request = %{"op" => "propose", "changes" => [
      %{"action" => "destroy_subtype", "type" => "worker", "name" => "restricted"}
    ]}

    assert {%{"error" => "proposal_denied"}, ^s} = call(s, request)
    assert Store.query(db, "SELECT COUNT(*) FROM proposals") == [[0]]
    authorized = %{s | cfg: change(cfg, %{"action" => "privilege", "name" => "worker",
      "privileges" => ["propose:destroy_subtype", "propose:instance_access"]})}
    assert {%{"ok" => id}, ^authorized} = call(authorized, request)
    assert is_binary(id)
  end
end

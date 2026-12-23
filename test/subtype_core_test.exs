defmodule Curatorium.SubtypeCoreTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Core, Policy, Store}

  defp change(cfg, change) do
    {:ok, next} = Policy.apply_change(cfg, change)
    next
  end

  defp setup_config do
    manifest = %{"name" => "worker", "kind" => "service", "runtime" => "python",
      "command" => ["python3"], "files" => %{"main.py" => "pass"},
      "security" => "Parent promises.", "network" => false, "shared" => false,
      "endpoint" => nil, "instantiable" => true}
    Policy.empty()
    |> change(%{"action" => "define", "manifest" => manifest})
    |> change(%{"action" => "state", "name" => "worker", "running" => true})
    |> change(%{"action" => "privilege", "name" => "worker", "privileges" => ["inspect:design", "instantiate"]})
    |> change(%{"action" => "define_subtype", "type" => "worker", "name" => "restricted", "security" => "Additional promises."})
    |> change(%{"action" => "instantiate", "type" => "worker", "instance" => "member", "subtype" => "restricted"})
    |> change(%{"action" => "message_access", "from" => "worker", "to" => "worker", "allow" => true})
  end

  defp call(s, name, request) do
    actor = {name, s.cfg["containers"][name]["generation"]}
    {:reply, reply, next} = Core.handle_call({:rpc, actor, request}, self(), s)
    {reply, next}
  end

  test "design inspection includes membership, subtype policy and both inherited models" do
    db = Store.open(":memory:")
    s = Curatorium.TestConfig.state(db, setup_config(), 0)
    assert {%{"ok" => context}, ^s} = call(s, "worker", %{"op" => "design_context"})
    assert context["containers"]["worker/member"]["subtype"] == "restricted"
    models = [%{"type" => "worker", "subtype" => nil, "security" => "Parent promises."},
      %{"type" => "worker", "subtype" => "restricted", "security" => "Additional promises."}]
    assert context["containers"]["worker/member"]["effective_security_models"] == models
    assert context["subtypes"]["worker"]["restricted"]["effective_security_models"] == models
    assert context["subtypes"]["worker"]["restricted"]["allow_privileges"] == []
    assert context["types"]["worker"]["effective_security_models"] == [hd(models)]
    assert {%{"ok" => definition}, ^s} = call(s, "worker", %{"op" => "design_definition", "name" => "worker/member"})
    assert definition["effective_security_models"] == models
    :ok = Exqlite.Sqlite3.close(db)
  end

  test "queued messages retain Core-attested membership rather than body claims" do
    db = Store.open(":memory:")
    s = Curatorium.TestConfig.state(db, setup_config(), 0)
    assert {%{"ok" => _}, ^s} = call(s, "worker/member", %{"op" => "send", "to" => "worker", "body" => %{"subtype" => "forged"}})
    assert {%{"ok" => message}, ^s} = call(s, "worker", %{"op" => "receive"})
    assert message["from"]["subtype"] == "restricted"
    assert message["from"] == Policy.identity(s.cfg, "worker/member")
    assert message["body"]["subtype"] == "forged"
    :ok = Exqlite.Sqlite3.close(db)
  end

  test "instantiate RPC forwards subtype and returns assigned membership" do
    db = Store.open(":memory:")
    s = Curatorium.TestConfig.state(db, setup_config(), 0)
    assert {%{"ok" => %{"identity" => identity}}, next} = call(s, "worker", %{"op" => "instantiate", "type" => "worker", "instance" => "rpc-member", "subtype" => "restricted"})
    assert identity["subtype"] == "restricted"
    assert identity == Policy.identity(next.cfg, "worker/rpc-member")
    assert next.cfg["containers"]["worker/rpc-member"]["subtype"] == "restricted"
    :ok = Exqlite.Sqlite3.close(db)
  end
end

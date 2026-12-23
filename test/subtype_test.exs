defmodule Curatorium.SubtypeTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Policy, Snapshot}

  defp setup_config do
    manifest = %{"name" => "worker", "kind" => "service", "runtime" => "python",
      "command" => ["python3", "main.py"], "files" => %{"main.py" => "pass"},
      "security" => "Parent contract", "network" => false, "shared" => false,
      "endpoint" => nil, "instantiable" => true, "workspace_allocatable" => %{"project" => "rw"},
      "scopes" => ["basic", "admin"]}
    {:ok, cfg} = Policy.apply_changes(Policy.empty(), [
      %{"action" => "define", "manifest" => manifest},
      %{"action" => "define_subtype", "type" => "worker", "name" => "restricted",
        "security" => "Additional contract", "workspace_allocatable" => %{"project/public" => "ro"}},
      %{"action" => "instantiate", "type" => "worker", "instance" => "direct"},
      %{"action" => "instantiate", "type" => "worker", "instance" => "classified", "subtype" => "restricted",
        "workspace" => %{"project/public" => "ro"}}
    ])
    cfg
  end

  test "membership and inherited contracts are authenticated and immutable" do
    cfg = setup_config()
    assert Policy.identity(cfg, "worker/direct")["subtype"] == nil
    assert Policy.identity(cfg, "worker/classified")["subtype"] == "restricted"
    assert Policy.security_models(cfg, "worker/classified") == ["Parent contract", "Additional contract"]
    assert {:error, "invalid_instance"} = Policy.apply_change(cfg,
      %{"action" => "instantiate", "type" => "worker", "instance" => "classified", "subtype" => nil})
    assert {:error, "subtype_in_use_or_missing"} = Policy.apply_change(cfg,
      %{"action" => "destroy_subtype", "type" => "worker", "name" => "restricted"})
    assert {:error, "invalid_subtype"} = Policy.apply_change(cfg,
      %{"action" => "define_subtype", "type" => "worker", "name" => "other", "security" => "Contract", "command" => ["other"]})
    assert {:error, "invalid_instance"} = Policy.apply_change(cfg,
      %{"action" => "instantiate", "type" => "worker", "instance" => "missing", "subtype" => "absent"})
  end

  test "subtype and direct selectors combine with instance denials for each scope" do
    cfg = setup_config()
    rule = %{"action" => "instance_access", "from" => %{"type" => "worker", "subtype" => "restricted"},
      "to" => %{"type" => "worker"}, "allow" => true, "scope" => ["basic", "admin"]}
    direct = %{rule | "from" => %{"type" => "worker", "subtype" => nil}, "scope" => ["basic"]}
    deny = %{rule | "from" => %{"type" => "worker", "instance" => "classified"}, "allow" => false, "scope" => ["admin"]}
    {:ok, cfg} = Policy.apply_changes(cfg, [rule, direct, deny])
    assert Policy.connection_scopes(cfg, "worker/classified", "worker") == ["basic"]
    assert Policy.connection_scopes(cfg, "worker/direct", "worker") == ["basic"]
    assert Policy.connection_scopes(cfg, "worker", "worker") == ["basic"]
    {:ok, cfg} = Policy.apply_change(cfg, %{direct | "allow" => nil})
    assert Policy.connection_scopes(cfg, "worker/direct", "worker") == []
    assert Policy.connection_scopes(cfg, "worker/classified", "worker") == ["basic"]
    message = Map.drop(rule, ["scope"]) |> Map.put("action", "instance_message_access")
    {:ok, cfg} = Policy.apply_change(cfg, message)
    assert Policy.allowed?(cfg, "messages", "worker/classified", "worker")
    refute Policy.allowed?(cfg, "messages", "worker/direct", "worker")
    {:ok, cfg} = Policy.apply_change(cfg, %{message | "from" => %{"type" => "worker", "instance" => "classified"}, "allow" => false})
    refute Policy.allowed?(cfg, "messages", "worker/classified", "worker")
  end

  test "privilege denials override both type and individual grants" do
    cfg = setup_config()
    {:ok, cfg} = Policy.apply_changes(cfg, [
      %{"action" => "privilege", "name" => "worker", "privileges" => ["instantiate"]},
      %{"action" => "subtype_privilege", "type" => "worker", "name" => "restricted", "allow" => ["events:read"], "deny" => ["instantiate"]},
      %{"action" => "instance_privilege", "name" => "worker/classified", "allow" => ["instantiate"], "deny" => ["events:read"]}
    ])
    assert Policy.privileged?(cfg, "worker/direct", "instantiate")
    refute Policy.privileged?(cfg, "worker/classified", "instantiate")
    refute Policy.privileged?(cfg, "worker/classified", "events:read")
    assert {:error, "invalid_subtype_privileges"} = Policy.apply_change(cfg,
      %{"action" => "subtype_privilege", "type" => "worker", "name" => "restricted", "allow" => ["approve:define"], "deny" => []})
  end

  test "mount narrowing updates member generations while retaining private storage" do
    cfg = setup_config()
    before = cfg["containers"]["worker/classified"]
    assert Policy.workspace_mounts(Policy.container(cfg, "worker/classified")) == %{"project/public" => "ro"}
    assert {:error, "invalid_instance"} = Policy.apply_change(cfg,
      %{"action" => "instantiate", "type" => "worker", "instance" => "writable", "subtype" => "restricted", "workspace" => %{"project/public" => "rw"}})
    {:ok, cfg} = Policy.apply_change(cfg, %{"action" => "define_subtype", "type" => "worker", "name" => "restricted",
      "security" => "Additional contract", "workspace_allocatable" => %{}})
    assert Policy.workspace_mounts(Policy.container(cfg, "worker/classified")) == %{}
    after_change = cfg["containers"]["worker/classified"]
    assert before["generation"] != after_change["generation"]
    assert before["storage"] == after_change["storage"]
    files = Snapshot.files(cfg)
    assert {:ok, restored} = Snapshot.transition(cfg, files, [], %{}, %{})
    assert Snapshot.files(restored) == files
  end
end

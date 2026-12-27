defmodule Curatorium.InstanceBuildTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Build, Core, Policy, Runtime, Store}
  @image "sha256:" <> String.duplicate("a", 64)
  defp manifest(name, kind, instantiable) do
    %{"name" => name, "kind" => kind, "runtime" => "python", "command" => ["python3"],
      "files" => %{"main.py" => "pass"}, "security" => "test", "network" => false,
      "shared" => false, "endpoint" => nil, "instantiable" => instantiable}
  end
  defp change(cfg, c) do
    {:ok, cfg} = Policy.apply_change(cfg, c)
    cfg
  end
  defp define(cfg, m) do
    cfg |> change(%{"action" => "define", "manifest" => m})
    |> change(%{"action" => "state", "name" => m["name"], "running" => true})
  end
  defp setup_instances do
    Policy.empty()
    |> define(manifest("shell", "service", true))
    |> define(manifest("worker", "task", true))
    |> change(%{"action" => "privilege", "name" => "worker", "privileges" => ["instantiate", "destroy_instance"]})
    |> change(%{"action" => "access", "from" => "worker", "to" => "shell", "allow" => true})
    |> change(%{"action" => "message_access", "from" => "worker", "to" => "shell", "allow" => true})
    |> change(%{"action" => "instantiate", "type" => "worker", "instance" => "a"})
    |> change(%{"action" => "instantiate", "type" => "shell", "instance" => "b"})
  end
  test "instances inherit live type grants; instance prohibitions win and data identity is independent" do
    cfg = setup_instances()
    assert {:error, _} = Policy.apply_change(cfg, %{"action" => "destroy_instance", "name" => "missing"})
    assert Policy.privileged?(cfg, "worker/a", "instantiate")
    assert Policy.allowed?(cfg, "access", "worker/a", "shell/b")
    assert Policy.allowed?(cfg, "messages", "worker/a", "shell/b")
    assert cfg["containers"]["shell"]["storage"] != cfg["containers"]["shell/b"]["storage"]
    cfg = change(cfg, %{"action" => "instance_privilege", "name" => "worker/a",
      "allow" => ["instantiate"], "deny" => ["instantiate"]})
    refute Policy.privileged?(cfg, "worker/a", "instantiate")
    rule = %{"action" => "instance_access", "from" => %{"type" => "worker", "instance" => "a"},
      "to" => %{"type" => "shell"}, "allow" => false}
    cfg = change(cfg, rule)
    refute Policy.allowed?(cfg, "access", "worker/a", "shell/b")
    assert Policy.allowed?(cfg, "access", "worker", "shell/b")
    cfg = change(cfg, %{"action" => "instance_access", "from" => %{"type" => "worker"},
      "to" => %{"type" => "shell", "instance" => "b"}, "allow" => true})
    refute Policy.allowed?(cfg, "access", "worker/a", "shell/b")
    cfg = change(cfg, %{rule | "allow" => nil})
    assert Policy.allowed?(cfg, "access", "worker/a", "shell/b")
    old = cfg["containers"]["shell/b"]
    cfg = change(cfg, %{"action" => "destroy_instance", "name" => "shell/b"})
    assert cfg["retired"][old["storage"]] == old
    cfg = change(cfg, %{"action" => "instantiate", "type" => "shell", "instance" => "b"})
    refute cfg["containers"]["shell/b"]["storage"] == old["storage"]
    refute cfg["containers"]["shell/b"]["generation"] == old["generation"]
  end

  test "privileged generation and deletion go through Core; messages carry the actual generation identity" do
    cfg = setup_instances()
    db = Store.open(":memory:")
    Store.query(db, "INSERT INTO config VALUES(1,0,?)", [Jason.encode!(cfg)])
    initial = Curatorium.TestConfig.state(db,cfg,0)
    rpc = fn s, actor, request ->
      Core.handle_call({:rpc, {actor, s.cfg["containers"][actor]["generation"]}, request}, nil, s)
    end
    assert {:reply, %{"ok" => true}, ^initial} = rpc.(initial, "worker/a",
      %{"op" => "send", "to" => %{"type" => "shell", "instance" => "b"}, "body" => "hello", "from" => "root"})
    assert {:reply, %{"ok" => %{"from" => identity, "body" => "hello"}}, ^initial} = rpc.(initial, "shell/b", %{"op" => "receive"})
    assert identity == Policy.identity(cfg, "worker/a")
    request = %{"op" => "instantiate", "type" => "shell", "instance" => "c"}
    assert {:reply, %{"error" => "instance_management_denied"}, ^initial} = rpc.(initial, "shell/b", request)
    assert {:reply, %{"ok" => %{"epoch" => 1}}, created} = rpc.(initial, "worker/a", request)
    assert Policy.active?(created.cfg, "shell/c")
    assert {:reply, %{"ok" => true}, sleeping} = rpc.(created, "shell/c", %{"op" => "sleep"})
    assert {:reply, %{"ok" => %{"epoch" => 2}}, deleted} = rpc.(sleeping, "worker/a", %{"op" => "destroy_instance", "name" => "shell/c"})
    refute Policy.active?(deleted.cfg, "shell/c")
    assert map_size(deleted.cfg["retired"]) == 1
    Exqlite.Sqlite3.close(db)
  end

  test "approved build recipe uses pinned bases, rewrites RUN for the isolated proxy and rejects remote fetching instructions" do
    source = "FROM " <> "python" <> "\nCOPY requirements.txt /tmp/requirements.txt\nRUN pip install -r /tmp/requirements.txt"
    m = manifest("worker", "task", true) |> Map.put("build", %{"containerfile" => source, "context" => %{"requirements.txt" => "requests"}, "network" => true})
    assert Policy.manifest?(m)
    assert {:ok, file} = Build.containerfile(source, "python", true)
    assert file =~ ~s(RUN ["/curatorium/proxy-entry","/bin/sh","-c","pip install)
    for invalid <- ["FROM python:latest", "FROM " <> "python" <> "\nADD https://example.com/a /a",
      "FROM " <> "python" <> "\nCOPY --from=python:latest /a /a", "FROM " <> "python" <> "\nRUN --network=host echo hi"] do
      assert {:error, _} = Build.containerfile(invalid, "python", true)
    end
    stages = "FROM " <> "python" <> " AS compile\nRUN echo hi\nFROM " <> "python" <> "\nCOPY --from=compile /tmp/a /tmp/a"
    assert {:ok, compiled} = Build.containerfile(stages, "python", false)
    assert compiled =~ ~s(COPY --from=compile ["/tmp/a","/tmp/a"])
    cfg = define(Policy.empty(), m)
    assert cfg["types"]["worker"]["manifest"] == m
    cfg = change(cfg, %{"action" => "instantiate", "type" => "worker", "instance" => "a"})
    assert Policy.container(cfg, "worker/a")["revision"] == cfg["types"]["worker"]["revision"]
    d = Policy.container(cfg, "worker/a")
    assert {%{"running" => false}, "building"} = Runtime.effective_definition(d, %{}, %{"python"=>@image})
    assert {%{"running" => false}, "build_failed"} = Runtime.effective_definition(d, %{d["revision"] => %{"error" => "build_failed"}}, %{"python"=>@image})
    image = "sha256:" <> String.duplicate("b", 64)
    assert {%{"running" => true, "manifest" => %{"image" => ^image}}, nil} = Runtime.effective_definition(d, %{d["revision"] => %{"image" => image}}, %{"python"=>@image})
    rebuilt = change(cfg, %{"action" => "build", "name" => "worker"})
    refute rebuilt["types"]["worker"]["revision"] == cfg["types"]["worker"]["revision"]
    refute Policy.identity(rebuilt, "worker/a") == Policy.identity(cfg, "worker/a")
  end
end

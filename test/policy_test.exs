defmodule Curatorium.PolicyTest do
  use ExUnit.Case, async: true
  alias Curatorium.Policy

  defp manifest(name, kind) do
    %{"name" => name, "kind" => kind, "image" => "sha256:" <> String.duplicate("a", 64),
      "command" => ["python3", "/curatorium/code/main.py"], "files" => %{"main.py" => "print('hello')"},
      "security" => "No credential access.", "network" => false, "shared" => false, "endpoint" => nil}
  end

  test "definition, activation and service connection grant are separate operations" do
    {:ok, cfg} = Policy.apply_change(Policy.empty(), %{"action" => "define", "manifest" => manifest("worker", "task")})
    {:ok, cfg} = Policy.apply_change(cfg, %{"action" => "define", "manifest" => manifest("storage", "service")})
    refute Policy.active?(cfg, "worker")
    refute ["worker", "storage"] in cfg["access"]
    {:ok, cfg} = Policy.apply_change(cfg, %{"action" => "state", "name" => "worker", "running" => true})
    assert Policy.active?(cfg, "worker")
    {:ok, cfg} = Policy.apply_change(cfg, %{"action" => "access", "from" => "worker", "to" => "storage", "allow" => true})
    assert ["worker", "storage"] in cfg["access"]
  end

  test "a task cannot be defined with IP networking or granted approval authority" do
    m = manifest("worker", "task")
    assert {:error, "invalid_manifest"} = Policy.apply_change(Policy.empty(), %{"action" => "define", "manifest" => %{m | "network" => true}})
    {:ok, cfg} = Policy.apply_change(Policy.empty(), %{"action" => "define", "manifest" => m})
    assert {:error, "invalid_privileges"} = Policy.apply_change(cfg, %{"action" => "privilege", "name" => "worker", "privileges" => ["approve:define"]})
  end

  test "design metadata and proposal privileges do not confer review or approval" do
    m = Map.put(manifest("storage", "service"), "protocol", "JSON request and response.")
    {:ok, cfg} = Policy.apply_change(Policy.empty(), %{"action" => "define", "manifest" => m})
    {:ok, cfg} = Policy.apply_change(cfg, %{"action" => "privilege", "name" => "storage",
      "privileges" => ["inspect:design", "propose:define"]})
    assert Policy.privileged?(cfg, "storage", "inspect:design")
    assert Policy.privileged?(cfg, "storage", "propose:define")
    refute Policy.privileged?(cfg, "storage", "approve:define")
    refute Policy.privileged?(cfg, "storage", "review")
    refute Policy.manifest?(Map.put(manifest("worker", "task"), "protocol", "not a service"))
  end

end

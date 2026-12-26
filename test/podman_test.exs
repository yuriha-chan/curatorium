defmodule Curatorium.PodmanTest do
  use ExUnit.Case, async: true
  alias Curatorium.Podman

  test "discover the native Libpod API rather than the Docker compatibility API" do
    reply = %{"ApiVersion" => "1.41", "Components" => [
      %{"Name" => "Podman Engine", "Details" => %{"APIVersion" => "4.9.3"}},
      %{"Name" => "Conmon", "Version" => "2.1.10"}
    ]}
    assert {:ok, "4.9.3"} = Podman.api_version(reply)
    assert {:error, _} = Podman.api_version(%{"ApiVersion" => "1.41"})
    assert {:error, _} = Podman.api_version(%{"Components" => [
      %{"Name" => "Podman Engine", "Details" => %{"APIVersion" => "../info"}}
    ]})
  end

  test "container init forwards SIGTERM with a five-second stop timeout" do
    manifest = %{"image" => "sha256:test", "command" => ["/bin/worker"], "network" => false}
    spec = Podman.container_spec("worker", "instance", "generation", manifest, [], false)
    assert Map.take(spec, ~w(init stop_signal stop_timeout)) ==
      %{"init" => true, "stop_signal" => 15, "stop_timeout" => 5}
  end

  test "HTTP service grant installs a loopback proxy without changing the container network" do
    cfg = Enum.reduce(~w(shell worker dialogue http llm), Curatorium.Policy.empty(), fn name, cfg ->
      m = %{"name" => name, "kind" => if(name in ~w(http llm), do: "service", else: "task"), "runtime" => "python", "command" => ["python3"], "files" => %{"main.py" => "pass"}, "security" => "test", "network" => false, "shared" => false, "endpoint" => nil}
      {:ok, cfg} = Curatorium.Policy.apply_change(cfg, %{"action" => "define", "manifest" => m})
      cfg
    end)
    cfg = Map.put(cfg, "access", [["shell", "http", ["basic"]], ["worker", "http", ["basic"]], ["dialogue", "llm", ["basic"]]])
    assert Curatorium.Runtime.proxy_enabled?(cfg, "shell")
    assert Curatorium.Runtime.proxy_enabled?(cfg, "worker")
    refute Curatorium.Runtime.proxy_enabled?(cfg, "dialogue")
    refute Curatorium.Runtime.proxy_enabled?(cfg, "http")

    manifest = %{"image" => "sha256:test", "command" => ["/bin/worker", "argument with space"], "network" => false}
    proxied = Podman.container_spec("worker", "instance", "generation", manifest, [], true)
    plain = Podman.container_spec("worker", "instance", "generation", manifest, [], false)
    assert proxied["entrypoint"] == ["/curatorium/proxy-entry"]
    assert proxied["command"] == manifest["command"]
    assert plain["entrypoint"] == ["/bin/worker"]
    assert plain["command"] == ["argument with space"]
    for key <- ~w(http_proxy https_proxy HTTP_PROXY HTTPS_PROXY) do
      assert proxied["env"][key] == "http://127.0.0.1:3128"
      refute Map.has_key?(plain["env"], key)
    end
    assert proxied["labels"]["curatorium.http-proxy"] == "true"
    assert plain["labels"]["curatorium.http-proxy"] == "false"
    assert proxied["netns"] == plain["netns"]
    assert proxied["netns"] == %{"nsmode" => "none"}
    assert proxied["cap_drop"] == ["ALL"]
    assert proxied["no_new_privileges"]
    refute proxied["env_host"]
    refute proxied["httpproxy"]
    refute Map.has_key?(proxied, "resource_limits")
    refute Map.has_key?(plain, "resource_limits")
  end

end

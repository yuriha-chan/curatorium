defmodule Curatorium.ResourcePolicyTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Core, Gateway, Policy, Store}

  defp tcp_pair do
    {:ok, listener} = :gen_tcp.listen(0, [:binary, {:ip, {127, 0, 0, 1}}, {:active, false}, {:packet, :raw}])
    {:ok, {_, port}} = :inet.sockname(listener)
    {:ok, client} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, {:active, false}, {:packet, :raw}])
    {:ok, server} = :gen_tcp.accept(listener, 2_000)
    :gen_tcp.close(listener)
    {client, server}
  end

  defp define(cfg, name, kind, scopes \\ nil) do
    m = %{"name" => name, "kind" => kind, "runtime" => "python",
      "command" => ["python3"], "files" => %{"main.py" => "pass"},
      "security" => "Isolated.", "network" => false, "shared" => true, "endpoint" => nil}
    m = if scopes, do: Map.put(m, "scopes", scopes), else: m
    {:ok, cfg} = Policy.apply_change(cfg, %{"action" => "define", "manifest" => m})
    {:ok, cfg} = Policy.apply_change(cfg, %{"action" => "state", "name" => name, "running" => true})
    cfg
  end

  defp actor(cfg, name), do: {name, cfg["containers"][name]["generation"]}

  test "JSON frames are read across chunks without a fixed size ceiling" do
    {client, server} = tcp_pair()
    document = %{"ok" => String.duplicate("a", 2_000_000)}
    writer = Task.async(fn -> Gateway.send_json(client, document) end)
    {:ok, line} = Gateway.read_frame(server)
    assert Jason.decode!(line) == document
    assert :ok = Task.await(writer)
    :gen_tcp.close(client)
    :gen_tcp.close(server)
  end

  test "authorized connection waits for a service to accept, then relays bytes" do
    db = Store.open(":memory:")
    cfg = Policy.empty() |> define("caller", "task") |> define("service", "service", ["basic", "admin"])
    {:ok, cfg} = Policy.apply_change(cfg, %{"action" => "access", "from" => "caller", "to" => "service", "allow" => true})
    state = %{db: db, cfg: cfg, epoch: 0, offers: %{}, waiting: %{}, relays: %{}, runtime: %{status: %{}}}
    {caller, a} = tcp_pair()
    {service, b} = tcp_pair()
    assert {:reply, :ok, waiting} = Core.handle_call({:stream, actor(cfg, "caller"), %{"op" => "connect", "to" => "service", "scope" => ["admin"]}, a}, self(), state)
    assert [{^a, "caller", nil}] = waiting.waiting["service"]
    assert {:reply, :ok, connected} = Core.handle_call({:stream, actor(cfg, "service"), %{"op" => "accept"}, b}, self(), waiting)
    assert connected.waiting["service"] == []
    assert {:ok, line} = Gateway.read_frame(caller)
    assert Jason.decode!(line) == %{"ok" => true}
    assert {:ok, line} = Gateway.read_frame(service)
    assert Jason.decode!(line) == %{"ok" => true, "source" => Map.put(Policy.identity(cfg, "caller"), "scope", ["basic"])}
    :ok = :gen_tcp.send(caller, "hello")
    assert {:ok, "hello"} == :gen_tcp.recv(service, 5, 2_000)
    :gen_tcp.close(caller)
    :gen_tcp.close(service)
    :ok = Exqlite.Sqlite3.close(db)
  end

  test "authorized storage and messages are not cut off at former fixed limits" do
    db = Store.open(":memory:")
    cfg = Policy.empty() |> define("caller", "task") |> define("service", "service")
    {:ok, cfg} = Policy.apply_change(cfg, %{"action" => "message_access", "from" => "caller", "to" => "service", "allow" => true})
    state = %{db: db, cfg: cfg, epoch: 0, offers: %{}, waiting: %{}, relays: %{}, runtime: %{status: %{}}}
    for i <- 1..130 do
      assert {:reply, %{"ok" => true}, ^state} = Core.handle_call(
        {:rpc, actor(cfg, "caller"), %{"op" => "shared_put", "name" => "file-#{i}", "contents" => String.duplicate("x", 110_000)}}, self(), state)
      assert {:reply, %{"ok" => true}, ^state} = Core.handle_call(
        {:rpc, actor(cfg, "caller"), %{"op" => "send", "to" => "service", "body" => String.duplicate("x", 33_000)}}, self(), state)
    end
    assert [[130]] == Store.query(db, "SELECT count(*) FROM shared_files")
    assert [[130]] == Store.query(db, "SELECT count(*) FROM messages")
    :ok = Exqlite.Sqlite3.close(db)
  end
end

defmodule Curatorium.SleepTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Core, Policy, Store}

  defp call(s, name, request) do
    actor = {name, s.cfg["containers"][name]["generation"]}
    {:reply, reply, next} = Core.handle_call({:rpc, actor, request}, self(), s)
    {reply, next}
  end

  defp sleeping?(s, name) do
    {%{"ok" => %{"containers" => %{^name => %{"sleeping" => sleeping}}}}, _} =
      call(s, "root", %{"op" => "status"})
    sleeping
  end

  defp pair do
    {:ok, listener} = :gen_tcp.listen(0, [:binary, active: false])
    {:ok, port} = :inet.port(listener)
    {:ok, client} = :gen_tcp.connect({127, 0, 0, 1}, port, [:binary, active: false])
    {:ok, server} = :gen_tcp.accept(listener)
    :gen_tcp.close(listener)
    on_exit(fn -> :gen_tcp.close(client); :gen_tcp.close(server) end)
    {client, server}
  end

  test "a sleeping instance keeps its registration and wakes for authorized work" do
    db = Store.open(":memory:")
    manifest = %{"kind" => "service", "runtime" => "python", "command" => ["python3"],
      "files" => %{"main.py" => "pass"}, "security" => "Isolated", "network" => false,
      "shared" => false, "endpoint" => nil}
    root = Map.merge(manifest, %{"name" => "root", "kind" => "task", "endpoint" => "admin"})
    changes = Enum.flat_map(~w(worker sender stranger), fn name ->
      [%{"action" => "define", "manifest" => Map.put(manifest,"name",name)},
       %{"action" => "state", "name" => name, "running" => true}]
    end) ++ [
      %{"action" => "define", "manifest" => root},
      %{"action" => "state", "name" => "root", "running" => true},
      %{"action" => "privilege", "name" => "root", "privileges" => ["inspect"]},
      %{"action" => "access", "from" => "sender", "to" => "worker", "allow" => true},
      %{"action" => "message_access", "from" => "sender", "to" => "worker", "allow" => true}]
    {:ok, cfg} = Policy.apply_changes(Policy.empty(), changes)
    Store.query(db, "INSERT INTO config VALUES(1,0,?)", [Jason.encode!(cfg)])
    s = Curatorium.TestConfig.state(db, cfg, 0)
    storage = cfg["containers"]["worker"]["storage"]
    generation = cfg["containers"]["worker"]["generation"]
    assert {%{"ok" => true}, resting} = call(s, "worker", %{"op" => "sleep"})
    assert sleeping?(resting, "worker")
    assert resting.cfg == cfg
    assert {%{"ok" => true}, cancelled} = call(resting, "worker", %{"op" => "cancel_sleep"})
    assert sleeping?(cancelled, "worker") == false
    assert cancelled.cfg == cfg
    assert {%{"ok" => true}, resting} = call(cancelled, "worker", %{"op" => "sleep"})
    assert {%{"ok" => true}, awake} = call(resting, "sender", %{"op" => "send", "to" => "worker", "body" => "wake"})
    assert sleeping?(awake, "worker") == false
    assert {%{"error" => "sleep_busy"}, ^awake} = call(awake, "worker", %{"op" => "sleep"})
    assert {%{"ok" => %{"body" => "wake"}}, drained} = call(awake, "worker", %{"op" => "receive"})
    assert {%{"ok" => true}, parked} = call(drained, "worker", %{"op" => "sleep", "now" => true})
    assert sleeping?(parked, "worker")
    assert parked.cfg["containers"]["worker"]["storage"] == storage
    assert parked.cfg["containers"]["worker"]["running"]
    assert parked.epoch == s.epoch
    assert {:reply, %{"error" => "inactive_identity"}, ^parked} =
      Core.handle_call({:rpc, {"worker", generation}, %{"op" => "receive"}}, self(), parked)

    {denied_peer, denied_sock} = pair()
    connect = %{"op" => "connect", "to" => "worker"}
    stranger = {"stranger", cfg["containers"]["stranger"]["generation"]}
    assert {:reply, :ok, ^parked} = Core.handle_call({:stream, stranger, connect, denied_sock}, self(), parked)
    assert {:ok, ~s({"error":"service_denied"}\n)} = :gen_tcp.recv(denied_peer, 0, 1_000)

    stop_plan = {parked.epoch, parked.runtime.sleep_revision}
    assert {:reply, true, ^parked} = Core.handle_call({:runtime_current, stop_plan}, self(), parked)

    {caller, waiting_sock} = pair()
    sender = {"sender", cfg["containers"]["sender"]["generation"]}
    assert {:reply, :ok, waking} = Core.handle_call({:stream, sender, connect, waiting_sock}, self(), parked)
    assert %{"worker" => [{^waiting_sock, "sender", nil}]} = waking.waiting
    assert sleeping?(waking, "worker") == false
    assert {:reply, false, ^waking} = Core.handle_call({:runtime_current, stop_plan}, self(), waking)
    {old_peer, old_sock} = pair()
    assert {:reply, :ok, ^waking} = Core.handle_call({:stream, {"worker", generation}, %{"op" => "accept"}, old_sock}, self(), waking)
    assert {:ok, ~s({"error":"inactive_identity"}\n)} = :gen_tcp.recv(old_peer, 0, 1_000)

    {new_peer, new_sock} = pair()
    worker = {"worker", waking.cfg["containers"]["worker"]["generation"]}
    assert {:reply, :ok, _} = Core.handle_call({:stream, worker, %{"op" => "accept"}, new_sock}, self(), waking)
    assert {:ok, ~s({"ok":true}\n)} = :gen_tcp.recv(caller, 0, 1_000)
    assert {:ok, hello} = :gen_tcp.recv(new_peer, 0, 1_000)
    assert %{"ok" => true, "source" => %{"id" => sender_id}} = Jason.decode!(hello)
    assert sender_id == elem(sender, 1)
  end
end

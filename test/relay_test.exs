defmodule Curatorium.RelayTest do
  use ExUnit.Case, async: true

  test "relay carries metadata and bidirectional raw bytes over real stream sockets" do
    roundtrip(tcp_pair(), tcp_pair())
  end

  @tag :requires_unix_socket
  test "relay works over filesystem Unix socket connections" do
    roundtrip(unix_pair(), unix_pair())
  end

  defp roundtrip({caller, a}, {service, b}) do
    {:ok, _relay} = Curatorium.Relay.start(a, b, %{"type" => "worker", "instance" => "default", "id" => "generation"})
    assert {:ok, line} = :gen_tcp.recv(caller, 0, 2_000)
    assert Jason.decode!(line) == %{"ok" => true}
    assert {:ok, line} = :gen_tcp.recv(service, 0, 2_000)
    assert Jason.decode!(line) == %{"ok" => true, "source" => %{"type" => "worker", "instance" => "default", "id" => "generation"}}

    :ok = :inet.setopts(caller, packet: :raw)
    :ok = :inet.setopts(service, packet: :raw)
    :ok = :gen_tcp.send(caller, <<0, 42, 255>>)
    assert {:ok, <<0, 42, 255>>} == :gen_tcp.recv(service, 3, 2_000)
    :ok = :gen_tcp.send(service, "response")
    assert {:ok, "response"} == :gen_tcp.recv(caller, 8, 2_000)
    :gen_tcp.close(caller)
    :gen_tcp.close(service)
  end

  defp tcp_pair do
    {:ok, listener} = :gen_tcp.listen(0, [:binary, {:ip, {127, 0, 0, 1}},
      {:packet, :line}, {:active, false}])
    {:ok, {address, port}} = :inet.sockname(listener)
    {:ok, client} = :gen_tcp.connect(address, port, [:binary, {:packet, :line}, {:active, false}], 2_000)
    {:ok, server} = :gen_tcp.accept(listener, 2_000)
    :gen_tcp.close(listener)
    {client, server}
  end

  defp unix_pair do
    path = Path.join(System.tmp_dir!(), "cu-" <> Curatorium.Policy.token())
    {:ok, listener} = :gen_tcp.listen(0, [:binary, {:ifaddr, {:local, path}},
      {:packet, :line}, {:active, false}])
    on_exit(fn -> File.rm(path) end)
    {:ok, client} = :gen_tcp.connect({:local, path}, 0, [:binary, {:packet, :line}, {:active, false}], 2_000)
    {:ok, server} = :gen_tcp.accept(listener, 2_000)
    :gen_tcp.close(listener)
    {client, server}
  end
end

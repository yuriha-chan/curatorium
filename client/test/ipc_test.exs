defmodule CuratoriumClient.IPCTest do
  use ExUnit.Case, async: false
  alias CuratoriumClient.IPC

  @tag :requires_unix_socket
  test "management IPC receives a complete large JSON response" do
    run = Path.join(System.tmp_dir!(), "cu-" <> Base.url_encode64(:crypto.strong_rand_bytes(12), padding: false))
    path = Path.join(run, "admin/admin.sock")
    File.mkdir_p!(Path.dirname(path))
    previous = Application.fetch_env(:curatorium_client, :run)
    Application.put_env(:curatorium_client, :run, run)
    on_exit(fn ->
      File.rm_rf!(run)
      case previous do
        {:ok, value} -> Application.put_env(:curatorium_client, :run, value)
        :error -> Application.delete_env(:curatorium_client, :run)
      end
    end)

    {:ok, listener} = :gen_tcp.listen(0, [:binary, {:ifaddr, {:local, path}},
      {:packet, :line}, {:active, false}])
    response = %{"containers" => Enum.map(1..100, fn n ->
      %{"name" => "task-#{n}", "config" => String.duplicate("x", 20_000)}
    end)}
    server = Task.async(fn ->
      {:ok, socket} = :gen_tcp.accept(listener, 2_000)
      {:ok, line} = :gen_tcp.recv(socket, 0, 2_000)
      assert Jason.decode!(line) == %{"op" => "status"}
      :ok = :gen_tcp.send(socket, Jason.encode!(response) <> "\n")
      :gen_tcp.close(socket)
    end)
    assert IPC.request(:root, %{"op" => "status"}) == response
    Task.await(server, 5_000)
    :gen_tcp.close(listener)
  end
end

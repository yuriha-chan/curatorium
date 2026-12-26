defmodule Curatorium.AdminReadinessTest do
  use ExUnit.Case, async: true
  alias Curatorium.AdminReadiness

  test "the auth endpoint responds and the admin endpoint requires a session" do
    run = Path.join(System.tmp_dir!(), "curatorium-probe-" <> Curatorium.Policy.token())
    on_exit(fn -> File.rm_rf!(run) end)
    auth = listener(run, "auth/auth.sock", %{"ok" => %{"initialized" => true}})
    assert {:error, "admin_endpoint_unready"} = AdminReadiness.check(run)
    assert :ok = Task.await(auth)

    auth = listener(run, "auth/auth.sock", %{"ok" => %{"initialized" => true}})
    admin = listener(run, "admin/admin.sock", %{"error" => "session_required"})
    assert :ok = AdminReadiness.check(run)
    assert :ok = Task.await(auth)
    assert :ok = Task.await(admin)
  end

  defp listener(run, relative, reply) do
    path = Path.join(run, relative)
    File.mkdir_p!(Path.dirname(path))
    File.rm(path)
    owner = self()
    task = Task.async(fn ->
      {:ok, listener} = :gen_tcp.listen(0, [:binary, ifaddr: {:local, path}, active: false, packet: :line])
      send(owner, {:listening, self()})
      {:ok, socket} = :gen_tcp.accept(listener, 1_000)
      {:ok, request} = :gen_tcp.recv(socket, 0, 1_000)
      assert Jason.decode!(request) == %{"op" => "status"}
      :ok = :gen_tcp.send(socket, Jason.encode!(reply) <> "\n")
      :gen_tcp.close(socket)
      :gen_tcp.close(listener)
    end)
    assert_receive {:listening, pid} when pid == task.pid
    task
  end
end

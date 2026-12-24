defmodule Curatorium.AdminReadiness do
  def check(run) do
    with {:ok, %{"ok" => %{"initialized" => initialized}}} when is_boolean(initialized) <-
           status(Path.join(run, "auth/auth.sock")) do
      case status(Path.join(run, "admin/admin.sock")) do
        {:ok, %{"error" => "session_required"}} -> :ok
        _ -> {:error, "admin_endpoint_unready"}
      end
    else
      _ -> {:error, "auth_endpoint_unready"}
    end
  end

  defp status(path) do
    with {:ok, socket} <- :gen_tcp.connect({:local, path}, 0,
           [:binary, active: false, packet: :line, packet_size: 4096, send_timeout: 500], 500) do
      try do
        with :ok <- :gen_tcp.send(socket, ~s({"op":"status"}\n)),
             {:ok, line} <- :gen_tcp.recv(socket, 0, 500) do
          Jason.decode(line)
        end
      after
        :gen_tcp.close(socket)
      end
    end
  end
end

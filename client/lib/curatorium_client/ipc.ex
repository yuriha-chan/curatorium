defmodule CuratoriumClient.IPC do
  require Logger
  @paths %{auth: "auth/auth.sock", root: "admin/admin.sock", dialogue: "user/user.sock"}

  def request(target, payload) do
    path = Path.join(Application.fetch_env!(:curatorium_client, :run), Map.fetch!(@paths, target))
    case :gen_tcp.connect({:local, path}, 0,
           [:binary, {:active, false}, {:packet, :line}, {:packet_size, 1_048_576}, {:buffer, 1_048_576},
            {:send_timeout, 5_000}, {:send_timeout_close, true}], 5_000) do
      {:ok, socket} ->
        try do
          case :gen_tcp.send(socket, Jason.encode!(payload) <> "\n") do
            :ok -> receive_response(socket, target, payload["op"])
            {:error, reason} -> failure(target, payload["op"], "container_send_failed", reason)
          end
        after
          :gen_tcp.close(socket)
        end
      {:error, reason} -> failure(target, payload["op"], "container_unavailable", reason)
    end
  end

  defp receive_response(socket, target, op) do
    timeout = if {target, op} in [{:dialogue, "chat"}, {:root, "review"}], do: :infinity, else: 150_000
    case :gen_tcp.recv(socket, 0, timeout) do
      {:ok, line} ->
        with true <- String.ends_with?(line, "\n"),
             {:ok, response} when is_map(response) <- Jason.decode(line) do
          response
        else
          _ -> failure(target, op, "container_response_invalid", :invalid_frame)
        end
      {:error, :timeout} -> failure(target, op, "container_response_timeout", :timeout)
      {:error, reason} when reason in [:closed, :econnreset] ->
        failure(target, op, "container_response_closed", reason)
      {:error, reason} -> failure(target, op, "container_response_failed", reason)
    end
  end

  defp failure(target, op, code, reason) do
    Logger.warning("IPC #{target}/#{op}: #{code} (#{inspect(reason)})")
    %{"error" => code}
  end
end

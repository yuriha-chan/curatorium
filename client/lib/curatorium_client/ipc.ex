defmodule CuratoriumClient.IPC do
  require Logger
  @paths %{auth: "auth/auth.sock", root: "admin/admin.sock", dialogue: "user/user.sock"}

  def request(target, payload) do
    path = Path.join(Application.fetch_env!(:curatorium_client, :run), Map.fetch!(@paths, target))
    case :gen_tcp.connect({:local, path}, 0,
           [:binary, {:active, false}, {:packet, :raw}]) do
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
    case read_frame(socket) do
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

  defp read_frame(sock, chunks \\ []) do
    case :gen_tcp.recv(sock, 0) do
      {:ok, bytes} ->
        case :binary.match(bytes, "\n") do
          :nomatch -> read_frame(sock, [bytes | chunks])
          {offset, 1} when offset == byte_size(bytes) - 1 ->
            {:ok, IO.iodata_to_binary(Enum.reverse([bytes | chunks]))}
          _ -> {:error, :unexpected_frame_data}
        end
      error -> error
    end
  end

  defp failure(target, op, code, reason) do
    Logger.warning("IPC #{target}/#{op}: #{code} (#{inspect(reason)})")
    %{"error" => code}
  end
end

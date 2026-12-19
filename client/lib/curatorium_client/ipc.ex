defmodule CuratoriumClient.IPC do
  @paths %{auth: "auth/auth.sock", root: "admin/admin.sock", dialogue: "user/user.sock"}

  def request(target, payload) do
    path = Path.join(Application.fetch_env!(:curatorium_client, :run), Map.fetch!(@paths, target))
    case :gen_tcp.connect({:local, path}, 0,
           [:binary, {:active, false}, {:packet, :line}, {:packet_size, 1_048_576},
            {:send_timeout, 5_000}, {:send_timeout_close, true}], 5_000) do
      {:ok, socket} ->
        try do
          with :ok <- :gen_tcp.send(socket, Jason.encode!(payload) <> "\n"),
               {:ok, line} <- :gen_tcp.recv(socket, 0, 150_000),
               {:ok, response} when is_map(response) <- Jason.decode(line) do
            response
          else
            _ -> %{"error" => "container_response_failed"}
          end
        after
          :gen_tcp.close(socket)
        end
      _ -> %{"error" => "container_unavailable"}
    end
  end
end

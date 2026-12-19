defmodule Curatorium.Gateway do
  use GenServer
  def start_link({actor, path}), do: GenServer.start_link(__MODULE__, {actor, path})

  def init({actor, path}) do
    File.rm(path)
    {:ok, listener} = :gen_tcp.listen(0, [
      :binary, {:ifaddr, {:local, path}}, {:packet, :line}, {:packet_size, 1_048_576}, {:buffer, 1_048_576},
      {:active, false}, {:backlog, 16}, {:send_timeout, 5_000}, {:send_timeout_close, true}
    ])
    File.chmod!(path, 0o600)
    for _ <- 1..8, do: spawn_link(fn -> accept(listener, actor) end)
    {:ok, listener}
  end

  def terminate(_, listener), do: :gen_tcp.close(listener)

  defp accept(listener, actor) do
    case :gen_tcp.accept(listener) do
      {:ok, sock} ->
        request(sock, actor)
        accept(listener, actor)
      {:error, :closed} -> :ok
      {:error, _} -> Process.sleep(250); accept(listener, actor)
    end
  end

  defp request(sock, actor) do
    with {:ok, line} <- :gen_tcp.recv(sock, 0, 5_000),
         true <- String.ends_with?(line, "\n"),
         {:ok, %{"op" => op} = request} <- Jason.decode(line) do
      if op in ["connect", "accept"] do
        core = Process.whereis(Curatorium.Core)
        case :gen_tcp.controlling_process(sock, core) do
          :ok -> GenServer.call(core, {:stream, actor, request, sock}, 120_000)
          _ -> :gen_tcp.close(sock)
        end
      else
        result = GenServer.call(Curatorium.Core, {:rpc, actor, request}, 120_000)
        send_json(sock, result)
        :gen_tcp.close(sock)
      end
    else
      _ -> send_json(sock, %{"error" => "invalid_request"}); :gen_tcp.close(sock)
    end
  end

  def send_json(sock, data), do: :gen_tcp.send(sock, Jason.encode!(data) <> "\n")
end

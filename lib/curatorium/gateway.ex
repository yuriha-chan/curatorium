defmodule Curatorium.Gateway do
  use GenServer
  def start_link({actor, path}), do: GenServer.start_link(__MODULE__, {actor, path})

  def init({actor, path}) do
    File.rm(path)
    {:ok, listener} = :gen_tcp.listen(0, [
      :binary, {:ifaddr, {:local, path}}, {:packet, :raw}, {:active, false}
    ])
    File.chmod!(path, 0o600)
    Process.flag(:trap_exit, true)
    gateway = self()
    acceptor = spawn_link(fn -> accept(listener, gateway) end)
    {:ok, %{listener: listener, actor: actor, acceptor: acceptor, workers: %{}}}
  end

  def terminate(_, state) do
    :gen_tcp.close(state.listener)
    for {_, pid} <- state.workers, do: Process.exit(pid, :kill)
  end

  def handle_info({:accepted, sock}, state) do
    actor = state.actor
    {worker, ref} = :erlang.spawn_opt(fn ->
      receive do
        {:socket, socket} -> request(socket, actor)
      end
    end, [:link, :monitor])
    case :gen_tcp.controlling_process(sock, worker) do
      :ok ->
        send(worker, {:socket, sock})
        {:noreply, %{state | workers: Map.put(state.workers, ref, worker)}}
      _ ->
        Process.exit(worker, :kill)
        :gen_tcp.close(sock)
        {:noreply, state}
    end
  end
  def handle_info({:DOWN, ref, :process, _, _}, state),
    do: {:noreply, %{state | workers: Map.delete(state.workers, ref)}}
  def handle_info({:EXIT, pid, reason}, %{acceptor: pid} = state), do: {:stop, reason, state}
  def handle_info({:EXIT, _, _}, state), do: {:noreply, state}

  defp accept(listener, gateway) do
    case :gen_tcp.accept(listener) do
      {:ok, sock} ->
        case :gen_tcp.controlling_process(sock, gateway) do
          :ok -> send(gateway, {:accepted, sock})
          _ -> :gen_tcp.close(sock)
        end
        accept(listener, gateway)
      {:error, :closed} -> :ok
      {:error, _} -> Process.sleep(250); accept(listener, gateway)
    end
  end

  defp request(sock, actor) do
    with {:ok, line} <- read_frame(sock),
         true <- String.ends_with?(line, "\n"),
         {:ok, %{"op" => op} = request} <- Jason.decode(line) do
      if op in ["connect", "accept"] do
        core = Process.whereis(Curatorium.Core)
        case :gen_tcp.controlling_process(sock, core) do
          :ok -> GenServer.call(core, {:stream, actor, request, sock}, :infinity)
          _ -> :gen_tcp.close(sock)
        end
      else
        if op == "sleep" do
          GenServer.call(Curatorium.Core, {:sleep, actor, request, sock}, :infinity)
        else
          result = GenServer.call(Curatorium.Core, {:rpc, actor, request}, :infinity)
          send_json(sock, result)
        end
        :gen_tcp.close(sock)
      end
    else
      _ -> send_json(sock, %{"error" => "invalid_request"}); :gen_tcp.close(sock)
    end
  end

  def read_frame(sock, chunks \\ []) do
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

  def send_json(sock, data), do: :gen_tcp.send(sock, Jason.encode!(data) <> "\n")
end

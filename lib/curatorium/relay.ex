defmodule Curatorium.Relay do
  def start(a, b, sender) do
    pid = spawn_link(fn ->
      receive do
        :start ->
          with :ok <- Curatorium.Gateway.send_json(a, %{"ok" => true}),
               :ok <- Curatorium.Gateway.send_json(b, %{"ok" => true, "source" => sender}),
               :ok <- :inet.setopts(a, packet: :raw, active: :once),
               :ok <- :inet.setopts(b, packet: :raw, active: :once) do
            forward(a, b)
          end
      after
        5_000 -> :ok
      end
    end)
    with :ok <- :gen_tcp.controlling_process(a, pid),
         :ok <- :gen_tcp.controlling_process(b, pid) do
      send(pid, :start)
      {:ok, pid}
    else
      _ ->
        Process.unlink(pid)
        Process.exit(pid, :kill)
        :gen_tcp.close(a)
        :gen_tcp.close(b)
        {:error, "relay_failed"}
    end
  end

  defp forward(a, b) do
    receive do
      {:tcp, ^a, bytes} ->
        with :ok <- :gen_tcp.send(b, bytes), :ok <- :inet.setopts(a, active: :once), do: forward(a, b)
      {:tcp, ^b, bytes} ->
        with :ok <- :gen_tcp.send(a, bytes), :ok <- :inet.setopts(b, active: :once), do: forward(a, b)
      _ -> :ok
    after
      120_000 -> :ok
    end
  end
end

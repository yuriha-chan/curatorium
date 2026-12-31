defmodule CuratoriumClient.Filesystem do
  alias CuratoriumClient.Content

  @timeout 60_000

  def list(path), do: simple("list", [path])
  def stat(path), do: simple("stat", [path])
  def delete(path), do: simple("delete", [path])
  def copy(path, target), do: simple("copy", [path, target])
  def move(path, target), do: simple("move", [path, target])

  def open_read(path), do: open_stream("read", [path])

  def open_zip(path), do: open_stream("zip", [path])

  def open_write(path) do
    case start("write", [path]) do
      {:ok, port} ->
        case read_line(port, <<>>) do
          {:ok, %{"ok" => true}, _} ->
            sink = %Content.Sink{
              initial: port,
              write: fn p, data ->
                if Port.command(p, [<<byte_size(data)::32>>, data]), do: {:ok, p}, else: {:error, :write_failed}
              end,
              finish: fn p ->
                Port.command(p, <<0::32>>)
                case read_line(p, <<>>) do
                  {:ok, %{"ok" => true}, _} -> close_port(p); :ok
                  _ -> close_port(p); {:error, :workspace_operation_failed}
                end
              end,
              abort: fn p -> close_port(p) end
            }
            {:ok, sink}

          _ ->
            close_port(port)
            {:error, :workspace_operation_failed}
        end

      {:error, _} ->
        {:error, :workspace_operation_failed}
    end
  end

  defp open_stream(op, args) do
    case start(op, args) do
      {:ok, port} ->
        case read_line(port, <<>>) do
          {:ok, %{"ok" => %{"name" => name, "size" => size}}, rest} ->
            source = %Content.Source{
              initial: {port, rest, size},
              next: &next/1,
              close: fn {p, _, _} -> close_port(p) end
            }
            {:ok, %{name: name, source: source}}

          _ ->
            close_port(port)
            {:error, :workspace_operation_failed}
        end

      {:error, _} ->
        {:error, :workspace_operation_failed}
    end
  end

  defp simple(op, args) do
    case start(op, args) do
      {:ok, port} ->
        response = read_line(port, <<>>)
        close_port(port)

        case response do
          {:ok, %{"ok" => value}, _} -> {:ok, value}
          _ -> {:error, :workspace_operation_failed}
        end

      {:error, _} ->
        {:error, :workspace_operation_failed}
    end
  end

  defp start(op, args) do
    python = System.find_executable("python3") || raise "python3 is required for shared workspace access"
    script = Application.fetch_env!(:curatorium_client, :workspace_script)
    root = Application.fetch_env!(:curatorium_client, :workspace_root)
    options = [:binary, :exit_status, :use_stdio, {:args, Enum.map([script, root, op | args], &String.to_charlist/1)}]
    {:ok, Port.open({:spawn_executable, String.to_charlist(python)}, options)}
  rescue
    _ -> {:error, :start_failed}
  end

  defp read_line(port, buffer) do
    receive do
      {^port, {:data, data}} ->
        combined = buffer <> data
        case :binary.match(combined, "\n") do
          {position, 1} ->
            line = binary_part(combined, 0, position)
            rest = binary_part(combined, position + 1, byte_size(combined) - position - 1)
            case Jason.decode(line) do
              {:ok, value} when is_map(value) -> {:ok, value, rest}
              _ -> {:error, :invalid_response}
            end
          :nomatch -> read_line(port, combined)
        end
      {^port, {:exit_status, _}} -> {:error, :closed}
    after
      @timeout -> close_port(port); {:error, :timeout}
    end
  end

  defp next({port, buffer, remaining}) when buffer != <<>> do
    if byte_size(buffer) <= remaining do
      {:ok, buffer, {port, <<>>, remaining - byte_size(buffer)}}
    else
      {:error, :invalid_stream}
    end
  end

  defp next({port, <<>>, 0}) do
    receive do
      {^port, {:data, _}} -> {:error, :invalid_stream}
      {^port, {:exit_status, 0}} -> {:eof, {port, <<>>, 0}}
      {^port, {:exit_status, _}} -> {:error, :workspace_operation_failed}
    after
      @timeout -> {:error, :timeout}
    end
  end

  defp next({port, <<>>, remaining}) do
    receive do
      {^port, {:data, data}} ->
        if byte_size(data) <= remaining do
          {:ok, data, {port, <<>>, remaining - byte_size(data)}}
        else
          {:error, :invalid_stream}
        end
      {^port, {:exit_status, _}} -> {:error, :unexpected_eof}
    after
      @timeout -> {:error, :timeout}
    end
  end

  defp close_port(port) do
    if Port.info(port) != nil, do: Port.close(port)
  rescue
    ArgumentError -> :ok
  end
end

defmodule CuratoriumClient.Content do
  import Plug.Conn

  defmodule Source do
    defstruct [:initial, :next, :close]
  end

  defmodule Sink do
    defstruct [:initial, :write, :finish, :abort]
  end

  def send(conn, filename, %Source{} = source) do
    conn =
      conn
      |> put_resp_header("content-disposition", content_disposition(filename))
      |> put_resp_header("content-security-policy", "default-src 'none'; sandbox")
      |> put_resp_header("x-content-type-options", "nosniff")
      |> put_resp_content_type("application/octet-stream", nil)
      |> send_chunked(200)
    pump(conn, source.initial, source)
  end

  def receive(conn, %Sink{} = sink) do
    case read(conn, sink, sink.initial) do
      {:ok, conn, state} ->
        case sink.finish.(state) do
          :ok -> {:ok, conn}
          {:error, _} -> {:error, conn}
        end
      {:error, conn, state} ->
        sink.abort.(state)
        {:error, conn}
    end
  end

  defp pump(conn, state, source) do
    case source.next.(state) do
      {:ok, chunk, next} ->
        case chunk(conn, chunk) do
          {:ok, conn} -> pump(conn, next, source)
          {:error, _} -> source.close.(next); conn
        end
      {:eof, next} ->
        source.close.(next); conn
      {:error, _} ->
        source.close.(state); conn
    end
  end

  defp read(conn, sink, state) do
    case read_body(conn, length: 1_048_576) do
      {:ok, body, conn} ->
        write_chunk(conn, sink, state, body, :done)
      {:more, body, conn} ->
        write_chunk(conn, sink, state, body, :more)
      {:error, _} ->
        {:error, conn, state}
    end
  end

  defp write_chunk(conn, sink, state, <<>>, :more), do: read(conn, sink, state)
  defp write_chunk(conn, _sink, state, <<>>, :done), do: {:ok, conn, state}
  defp write_chunk(conn, sink, state, body, next) do
    case sink.write.(state, body) do
      {:ok, state} -> if next == :more, do: read(conn, sink, state), else: {:ok, conn, state}
      {:error, _} -> {:error, conn, state}
    end
  end

  defp content_disposition(filename) do
    fallback = filename |> String.replace(~r/[^A-Za-z0-9._-]/u, "_") |> String.slice(0, 100)
    fallback = if fallback == "", do: "download", else: fallback
    encoded = URI.encode(filename, &URI.char_unreserved?/1)
    ~s(attachment; filename="#{fallback}"; filename*=UTF-8''#{encoded})
  end
end

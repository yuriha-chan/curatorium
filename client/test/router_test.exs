defmodule CuratoriumClient.RouterTest do
  use ExUnit.Case, async: true
  import Plug.Test
  import Plug.Conn
  alias CuratoriumClient.{Router, Callback}

  test "web client serves its static interface and rejects cross-origin requests" do
    c = Router.call(conn(:get, "/"), [])
    assert c.status == 200
    assert get_resp_header(c, "content-security-policy") != []
    c = conn(:post, "/api/auth", ~s({"op":"status"}))
        |> put_req_header("origin", "https://other.example")
        |> put_req_header("content-type", "application/json")
        |> Router.call([])
    assert c.status == 400
  end

  test "bootstrap and arbitrary administrative operations cannot be forwarded" do
    for {path, op} <- [{"/api/auth", "bootstrap"}, {"/api/admin", "connect"}] do
      c = conn(:post, path, Jason.encode!(%{"op" => op}))
          |> put_req_header("origin", "https://curatorium.example")
          |> put_req_header("content-type", "application/json")
          |> Router.call([])
      assert Jason.decode!(c.resp_body) == %{"error" => "unknown_operation"}
    end
  end

  test "Cowboy accepts a request body arriving in multiple network writes" do
    {:ok, _} = Application.ensure_all_started(:plug_cowboy)
    ref = make_ref()
    {:ok, _} = Plug.Cowboy.http(Router, [], ref: ref, port: 0, ip: {127,0,0,1})
    on_exit(fn -> Plug.Cowboy.shutdown(ref) end)
    {:ok, socket} = :gen_tcp.connect({127,0,0,1}, :ranch.get_port(ref), [:binary, active: false])
    body = Jason.encode!(%{"op" => "unknown", "data" => String.duplicate("a", 1_100_000)})
    :ok = :gen_tcp.send(socket, "POST /api/auth HTTP/1.1\r\nHost: curatorium.example\r\nOrigin: https://curatorium.example\r\nContent-Type: application/json\r\nContent-Length: #{byte_size(body)}\r\nConnection: close\r\n\r\n")
    Process.sleep(100)
    <<first::binary-size(12), rest::binary>> = body
    :ok = :gen_tcp.send(socket, first)
    Process.sleep(100)
    :ok = :gen_tcp.send(socket, rest)
    response = receive_all(socket, [])
    assert response =~ "HTTP/1.1 400"
    assert response =~ ~s({"error":"unknown_operation"})
  end

  defp receive_all(socket, chunks) do
    case :gen_tcp.recv(socket, 0, 5_000) do
      {:ok, chunk} -> receive_all(socket, [chunk | chunks])
      {:error, :closed} -> IO.iodata_to_binary(Enum.reverse(chunks))
    end
  end

  test "loopback callback forwards to the configured origin in a fragment" do
    c = Callback.call(conn(:get, "/auth/callback?code=test&state=state"), [])
    assert c.status == 303
    [url] = get_resp_header(c, "location")
    assert String.starts_with?(url, "https://curatorium.example/#oauth=")
    [_, query] = String.split(url, "#oauth=")
    assert URI.decode_www_form(query) == "http://127.0.0.1:1455/auth/callback?code=test&state=state"
  end
end

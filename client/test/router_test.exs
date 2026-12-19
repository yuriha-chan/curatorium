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

  test "loopback callback forwards to the configured origin in a fragment" do
    c = Callback.call(conn(:get, "/auth/callback?code=test&state=state"), [])
    assert c.status == 303
    [url] = get_resp_header(c, "location")
    assert String.starts_with?(url, "https://curatorium.example/#oauth=")
    [_, query] = String.split(url, "#oauth=")
    assert URI.decode_www_form(query) == "http://127.0.0.1:1455/auth/callback?code=test&state=state"
  end
end

defmodule CuratoriumClient.Callback do
  import Plug.Conn
  def init(opts), do: opts
  def call(%{method: "GET", request_path: "/auth/callback", query_string: query} = conn, _opts)
      when byte_size(query) in 1..16_000 do
    callback = "http://127.0.0.1:1455/auth/callback?" <> query
    destination = Application.fetch_env!(:curatorium_client, :origin) <> "/#oauth=" <> URI.encode_www_form(callback)
    conn |> put_resp_header("cache-control", "no-store") |> put_resp_header("referrer-policy", "no-referrer")
      |> put_resp_header("location", destination) |> send_resp(303, "")
  end
  def call(conn, _), do: send_resp(conn, 404, "Not found")
end

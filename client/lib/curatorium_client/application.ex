defmodule CuratoriumClient.Application do
  use Application

  def start(_type, _args) do
    origin = System.get_env("CURATORIUM_ORIGIN", "https://localhost:8443")
    uri = URI.parse(origin)
    if uri.scheme != "https" or uri.host == nil or uri.path not in [nil, ""] or uri.query != nil or uri.fragment != nil or uri.userinfo != nil,
      do: raise("CURATORIUM_ORIGIN must be an exact HTTPS origin")

    run = System.get_env("CURATORIUM_RUN") || Path.join(System.fetch_env!("XDG_RUNTIME_DIR"), "curatorium")
    Application.put_env(:curatorium_client, :origin, origin)
    Application.put_env(:curatorium_client, :run, run)
    {:ok, bind} = :inet.parse_address(String.to_charlist(System.get_env("CURATORIUM_WEB_BIND", "127.0.0.1")))
    cert = System.fetch_env!("CURATORIUM_TLS_CERT")
    key = System.fetch_env!("CURATORIUM_TLS_KEY")
    children = [
      {Plug.Cowboy, scheme: :https, plug: CuratoriumClient.Router,
        options: [ip: bind, port: uri.port || 443, certfile: cert, keyfile: key]},
      {Plug.Cowboy, scheme: :http, plug: CuratoriumClient.Callback,
        options: [ip: {127,0,0,1}, port: 1455]}
    ]
    Supervisor.start_link(children, strategy: :one_for_one, name: CuratoriumClient.Supervisor)
  end
end

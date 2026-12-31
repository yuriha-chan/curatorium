defmodule CuratoriumClient.Application do
  use Application

  def start(_type, _args) do
    origin = System.get_env("CURATORIUM_ORIGIN", "https://localhost:8443")
    uri = URI.parse(origin)
    if uri.scheme != "https" or uri.host == nil or uri.path not in [nil, ""] or uri.query != nil or uri.fragment != nil or uri.userinfo != nil,
      do: raise("CURATORIUM_ORIGIN must be an exact HTTPS origin")

    run = System.get_env("CURATORIUM_RUN") || Path.join(System.fetch_env!("XDG_RUNTIME_DIR"), "curatorium")
    workspace = System.get_env("CURATORIUM_WORKSPACE") || case System.get_env("CURATORIUM_DATA") do
      nil -> Path.expand("../data/workspace")
      data -> Path.join(data, "workspace")
    end
    Application.put_env(:curatorium_client, :origin, origin)
    Application.put_env(:curatorium_client, :run, run)
    Application.put_env(:curatorium_client, :workspace_root, Path.expand(workspace))
    Application.put_env(:curatorium_client, :workspace_script, Application.app_dir(:curatorium_client, "priv/workspace_fs.py"))
    router = case System.get_env("CURATORIUM_WEB_MODE", "tls") do
      "tls" ->
        {:ok, bind} = :inet.parse_address(String.to_charlist(System.get_env("CURATORIUM_WEB_BIND", "127.0.0.1")))
        cert = System.fetch_env!("CURATORIUM_TLS_CERT")
        key = System.fetch_env!("CURATORIUM_TLS_KEY")
        {Plug.Cowboy, scheme: :https, plug: CuratoriumClient.Router,
          options: [ip: bind, port: uri.port || 443, certfile: cert, keyfile: key,
            protocol_options: [idle_timeout: :infinity, inactivity_timeout: :infinity]]}
      "proxy" ->
        if System.get_env("CURATORIUM_WEB_BIND", "127.0.0.1") != "127.0.0.1",
          do: raise("proxy mode requires a loopback-only CURATORIUM_WEB_BIND")
        port = case Integer.parse(System.get_env("CURATORIUM_WEB_PORT", "8080")) do
          {port, ""} when port in 1..65_535 and port != 1455 -> port
          _ -> raise("CURATORIUM_WEB_PORT must be a valid port other than 1455")
        end
        {Plug.Cowboy, scheme: :http, plug: CuratoriumClient.Router,
          options: [ip: {127,0,0,1}, port: port,
            protocol_options: [idle_timeout: :infinity, inactivity_timeout: :infinity]]}
      _ -> raise("CURATORIUM_WEB_MODE must be tls or proxy")
    end
    children = [router,
      {Plug.Cowboy, scheme: :http, plug: CuratoriumClient.Callback,
        options: [ip: {127,0,0,1}, port: 1455]}
    ]
    Supervisor.start_link(children, strategy: :one_for_one, name: CuratoriumClient.Supervisor)
  end
end

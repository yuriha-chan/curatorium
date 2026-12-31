defmodule CuratoriumClient.Router do
  import Plug.Conn
  alias CuratoriumClient.{Content, Filesystem, IPC}

  @session "__Host-curatorium-session"
  @sudo "__Host-curatorium-sudo"
  @brand_assets %{
    "/icon-192.png" => "image/png",
    "/icon-512.png" => "image/png",
    "/favicon.svg" => "image/svg+xml",
    "/favicon-32.png" => "image/png",
    "/apple-touch-icon.png" => "image/png",
    "/icons/app.svg" => "image/svg+xml",
    "/icons/traced-64.png" => "image/png",
    "/icons/traced-128.png" => "image/png",
    "/icons/traced-192.png" => "image/png",
    "/icons/traced-512.png" => "image/png",
    "/icons/traced-1024.png" => "image/png",
    "/loading-128.webp" => "image/webp",
    "/loading-256.webp" => "image/webp"
  }
  @auth %{
    "status" => [], "logout" => [], "register_begin" => ["password"],
    "register_finish" => ["id", "credential"], "login_begin" => [],
    "login_finish" => ["id", "credential"], "sudo_begin" => [], "sudo_finish" => ["id", "credential"]
  }
  @admin %{
    "status" => [], "proposals" => [], "audit" => ["before", "limit"], "definition" => ["name"], "proposal" => ["id", "commit"],
    "task_history" => ["name"], "task_revision" => ["name", "revision"], "rollback_task" => ["name", "revision", "expected_epoch"],
    "propose" => ["changes", "title", "expected_epoch", "thread", "message"], "apply_changes" => ["changes", "title", "expected_epoch"], "review" => ["id", "commit", "language", "length", "include_related_implementation"], "decide" => ["id", "commit", "approve", "review_digest", "expected_epoch"],
    "submit_review" => ["id", "commit", "expected_epoch", "review"],
    "remotes" => [], "remote_register" => ["name", "url", "ref"], "remote_remove" => ["name"],
    "remote_fetch" => ["name"], "remote_files" => ["name", "path"], "remote_propose" => ["name", "resolutions"],
    "merge_proposal" => ["id", "commit", "resolutions"], "thread_comment" => ["id", "commit", "body"],
    "secret_list" => [], "secret_set" => ["name", "value", "consumers"], "secret_consumers" => ["name", "consumers"], "secret_delete" => ["name"],
    "provider_status" => [], "provider_models" => ["provider"], "provider_select" => ["provider", "model"], "auxiliary_select" => ["provider", "model"],
    "provider_disconnect" => ["provider"], "oauth_begin" => [], "oauth_finish" => ["callback"],
    "go_connect" => ["key"], "go_oauth_begin" => [], "go_oauth_poll" => ["id"], "go_oauth_cancel" => ["id"], "credential_set" => ["endpoint", "model", "token"],
    "credential_status" => [], "credential_delete" => [], "credential_check" => []
  }

  def init(opts), do: opts

  def call(conn, _opts) do
    conn = conn
      |> put_resp_header("cache-control", "no-store")
      |> put_resp_header("referrer-policy", "no-referrer")
      |> put_resp_header("x-content-type-options", "nosniff")
      |> put_resp_header("x-frame-options", "DENY")
      |> put_resp_header("content-security-policy", "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob:; worker-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
      |> fetch_cookies()
    route(conn)
  end

  defp route(%{method: "GET", request_path: "/service-worker.js"} = conn) do
    conn
    |> put_resp_header("content-security-policy", "default-src 'none'")
    |> put_resp_content_type("text/javascript; charset=utf-8")
    |> send_file(200, Path.join(static_dir(), "service-worker.js"))
  end

  defp route(%{method: "GET", request_path: "/manifest.webmanifest"} = conn) do
    conn
    |> put_resp_content_type("application/manifest+json")
    |> send_file(200, Path.join(static_dir(), "manifest.webmanifest"))
  end

  defp route(%{method: "GET", request_path: path} = conn) when is_map_key(@brand_assets, path) do
    conn
    |> put_resp_content_type(Map.fetch!(@brand_assets, path), nil)
    |> send_file(200, Path.join(static_dir(), String.trim_leading(path, "/")))
  end

  defp route(%{method: "GET", request_path: "/widget-worker.js"} = conn) do
    conn
    |> put_resp_header("content-security-policy", "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'none'")
    |> put_resp_content_type("text/javascript; charset=utf-8")
    |> send_file(200, Path.join(static_dir(), "widget-worker.js"))
  end

  defp route(%{method: "GET", request_path: "/"} = conn) do
    nonce = Base.encode64(:crypto.strong_rand_bytes(24))
    [policy] = get_resp_header(conn, "content-security-policy")
    html = File.read!(Path.join(static_dir(), "index.html")) |> String.replace("__CSP_NONCE__", nonce)
    conn
    |> put_resp_header("content-security-policy", String.replace(policy, "style-src 'self'", "style-src 'self' 'nonce-#{nonce}'"))
    |> put_resp_content_type("text/html")
    |> send_resp(200, html)
  end

  defp route(%{method: "GET", request_path: path} = conn) when path in ["/app.js", "/style.css", "/math.css"] do
    type = if path == "/app.js", do: "text/javascript", else: "text/css"
    conn |> put_resp_content_type(type) |> send_file(200, Path.join(static_dir(), String.trim_leading(path, "/")))
  end

  defp route(%{method: "GET", request_path: "/assets/" <> name} = conn) do
    types = %{".js" => "text/javascript", ".css" => "text/css", ".woff2" => "font/woff2", ".woff" => "font/woff", ".ttf" => "font/ttf"}
    file = Path.join([static_dir(), "assets", name])
    if Regex.match?(~r/\A[A-Za-z0-9_-]+\.(js|css|woff2|woff|ttf)\z/, name) and File.regular?(file) do
      conn |> put_resp_header("cache-control", "public, max-age=31536000, immutable")
      |> put_resp_content_type(Map.fetch!(types, Path.extname(name))) |> send_file(200, file)
    else
      send_resp(conn, 404, "Not found")
    end
  end

  defp route(%{method: "GET", request_path: "/api/session"} = conn) do
    json(conn, IPC.request(:auth, auth_fields(conn, %{"op" => "status"})))
  end

  defp route(%{method: "GET", request_path: "/api/events"} = conn) do
    conn = fetch_query_params(conn)
    with {:ok, before} <- optional_integer(conn.query_params["before"]),
         {:ok, limit} <- optional_integer(conn.query_params["limit"]) do
      json(conn, IPC.request(:dialogue, auth_fields(conn, %{"op" => "events_read", "before" => before, "limit" => limit})))
    else
      _ -> json(conn, %{"error" => "invalid_page"})
    end
  end

  defp route(%{method: "GET", request_path: "/api/events/stream"} = conn) do
    conn = fetch_query_params(conn)
    cursor = List.first(get_req_header(conn, "last-event-id")) || conn.query_params["after"] || "0"
    with {:ok, id} when is_integer(id) and id >= 0 and id <= 9_223_372_036_854_775_807 <- optional_integer(cursor),
         {:ok, limit} <- optional_integer(conn.query_params["limit"]) do
      request = auth_fields(conn, %{"op" => "events_stream", "after" => id, "limit" => limit})
      case IPC.request(:dialogue, request) do
        %{"ok" => rows} when is_list(rows) ->
          conn = conn |> put_resp_content_type("text/event-stream") |> put_resp_header("x-accel-buffering", "no") |> send_chunked(200)
          stream(conn, request, rows)
        error -> json(conn, error)
      end
    else
      _ -> json(conn, %{"error" => "invalid_page"})
    end
  end

  defp route(%{method: "GET", request_path: path} = conn)
       when path in ["/api/workspace/list", "/api/workspace/stat", "/api/workspace/file", "/api/workspace/zip"] do
    conn = fetch_query_params(conn)
    with true <- authenticated?(conn),
         {:ok, target} <- workspace_path(conn.query_params["path"]) do
      case path do
        "/api/workspace/list" -> workspace_json(conn, Filesystem.list(target))
        "/api/workspace/stat" -> workspace_json(conn, Filesystem.stat(target))
        "/api/workspace/file" -> workspace_download(conn, Filesystem.open_read(target))
        "/api/workspace/zip" -> workspace_download(conn, Filesystem.open_zip(target))
      end
    else
      false -> json(conn, %{"error" => "session_required"})
      :error -> json(conn, %{"error" => "workspace_operation_failed"})
    end
  end

  defp route(%{method: "PUT", request_path: "/api/workspace/file"} = conn) do
    conn = fetch_query_params(conn)
    origin = Application.fetch_env!(:curatorium_client, :origin)
    with [^origin] <- get_req_header(conn, "origin"),
         [content_type] <- get_req_header(conn, "content-type"),
         true <- String.starts_with?(content_type, "application/octet-stream") do
      if authenticated?(conn) do
        case workspace_path(conn.query_params["path"]) do
          {:ok, target} ->
            case Filesystem.open_write(target) do
              {:ok, sink} ->
                case Content.receive(conn, sink) do
                  {:ok, conn} -> json(conn, %{"ok" => true})
                  {:error, conn} -> json(conn, %{"error" => "workspace_operation_failed"})
                end
              {:error, _} -> json(conn, %{"error" => "workspace_operation_failed"})
            end
          :error -> json(conn, %{"error" => "workspace_operation_failed"})
        end
      else
        json(conn, %{"error" => "session_required"})
      end
    else
      _ -> json(conn, %{"error" => "invalid_origin_or_request"})
    end
  end

  defp route(%{method: "POST", request_path: path} = conn)
       when path in ["/api/workspace/delete", "/api/workspace/copy", "/api/workspace/move"] do
    origin = Application.fetch_env!(:curatorium_client, :origin)
    with [^origin] <- get_req_header(conn, "origin"),
         [content_type] <- get_req_header(conn, "content-type"),
         true <- content_type == "application/json" or String.starts_with?(content_type, "application/json;"),
         {:ok, body, conn} <- read_json_body(conn),
         {:ok, payload} when is_map(payload) <- Jason.decode(body) do
      if authenticated?(conn) do
        case workspace_change(path, payload) do
          {:ok, result} -> workspace_json(conn, {:ok, result})
          :error -> json(conn, %{"error" => "workspace_operation_failed"})
        end
      else
        json(conn, %{"error" => "session_required"})
      end
    else
      _ -> json(conn, %{"error" => "invalid_origin_or_request"})
    end
  end

  defp route(%{method: "POST", request_path: path} = conn)
       when path in ["/api/auth", "/api/admin", "/api/chat"] do
    origin = Application.fetch_env!(:curatorium_client, :origin)
    with [^origin] <- get_req_header(conn, "origin"),
         [content_type] <- get_req_header(conn, "content-type"),
         true <- content_type == "application/json" or String.starts_with?(content_type, "application/json;"),
         {:ok, body, conn} <- read_json_body(conn),
         {:ok, payload} when is_map(payload) <- Jason.decode(body) do
      post(conn, path, payload)
    else
      _ -> json(conn, %{"error" => "invalid_origin_or_request"})
    end
  end

  defp route(conn), do: send_resp(conn, 404, "Not found")

  defp optional_integer(nil), do: {:ok, nil}
  defp optional_integer(value) when is_binary(value) do
    case Integer.parse(value) do
      {n, ""} -> {:ok, n}
      _ -> :error
    end
  end
  defp optional_integer(_), do: :error

  defp read_json_body(conn, chunks \\ []) do
    # Cowboy uses read_timeout as the body chunk collection period, not an
    # overall upload deadline. Its stream timer requires a finite integer.
    case read_body(conn) do
      {:more, body, conn} -> read_json_body(conn, [body | chunks])
      {:ok, body, conn} -> {:ok, IO.iodata_to_binary(Enum.reverse([body | chunks])), conn}
      error -> error
    end
  end

  defp post(conn, "/api/auth", %{"op" => op} = payload) do
    case Map.fetch(@auth, op) do
      {:ok, keys} ->
        response = IPC.request(:auth, auth_fields(conn, Map.take(payload, ["op" | keys])))
        auth_response(conn, op, response)
      :error -> json(conn, %{"error" => "unknown_operation"})
    end
  end

  defp post(conn, "/api/admin", %{"op" => op} = payload) do
    case Map.fetch(@admin, op) do
      {:ok, keys} -> json(conn, IPC.request(:root, auth_fields(conn, Map.take(payload, ["op" | keys]))))
      :error -> json(conn, %{"error" => "unknown_operation"})
    end
  end

  defp post(conn, "/api/chat", %{"op" => "distribution_merge_create", "name" => name, "commit" => commit})
      when is_binary(name) and is_binary(commit) do
    request = %{"op" => "distribution_merge_create", "name" => name, "commit" => commit}
    json(conn, IPC.request(:dialogue, auth_fields(conn, request)))
  end

  defp post(conn, "/api/chat", %{"op" => op} = payload)
      when op in ["models", "projects", "project_create", "conversations", "conversation_create", "conversation_rename", "conversation_settings", "history", "cancel", "fork", "steer", "answer", "retry_create", "conversation_delete"] do
    keys = case op do
      "cancel" -> ["request_id", "conversation"]
      "project_create" -> ["name", "title"]
      "conversation_create" -> ["project", "title", "task"]
      "conversation_rename" -> ["conversation", "title"]
      "fork" -> ["conversation", "message", "title"]
      "steer" -> ["conversation", "text"]
      "answer" -> ["conversation", "text", "question_id"]
      "retry_create" -> ["conversation"]
      "conversation_delete" -> ["conversation"]
      "history" -> ["conversation"]
      "conversation_settings" -> ["conversation", "selection", "effort"]
      _ -> []
    end
    json(conn, IPC.request(:dialogue, auth_fields(conn, Map.take(payload, ["op" | keys]))))
  end

  defp post(conn, "/api/chat", %{"stream" => true} = payload) do
    op = if payload["op"] == "watch", do: "watch", else: "chat"
    request = auth_fields(conn, Map.take(payload, ["text", "selection", "effort", "request_id", "stream", "conversation", "after_message"]) |> Map.put("op", op))
    conn = conn |> put_resp_content_type("application/x-ndjson") |> put_resp_header("x-accel-buffering", "no") |> send_chunked(200)
    case IPC.stream(:dialogue, request, conn, fn current, frame ->
      chunk(current, Jason.encode!(frame) <> "\n")
    end) do
      {:ok, current} -> current
      {:error, "client_disconnected", current} -> current
      {:error, reason, current} ->
        case chunk(current, Jason.encode!(%{"event" => "result", "response" => %{"error" => reason}}) <> "\n") do
          {:ok, next} -> next
          _ -> current
        end
    end
  end

  defp post(conn, "/api/chat", payload) do
    request = auth_fields(conn, Map.take(payload, ["text", "selection", "effort", "request_id", "conversation"]) |> Map.put("op", "chat"))
    json(conn, IPC.request(:dialogue, request))
  end

  defp post(conn, _, _), do: json(conn, %{"error" => "invalid_request"})

  defp authenticated?(conn) do
    response = IPC.request(:auth, auth_fields(conn, %{"op" => "status"}))
    match?(%{"ok" => %{"authenticated" => true}}, response)
  end

  defp workspace_path(path) when is_binary(path), do: {:ok, path}
  defp workspace_path(nil), do: {:ok, ""}
  defp workspace_path(_), do: :error

  defp workspace_change("/api/workspace/delete", %{"path" => path}) when is_binary(path),
    do: Filesystem.delete(path)
  defp workspace_change("/api/workspace/copy", %{"path" => path, "to" => target})
       when is_binary(path) and is_binary(target),
    do: Filesystem.copy(path, target)
  defp workspace_change("/api/workspace/move", %{"path" => path, "to" => target})
       when is_binary(path) and is_binary(target),
    do: Filesystem.move(path, target)
  defp workspace_change(_, _), do: :error

  defp workspace_json(conn, {:ok, value}), do: json(conn, %{"ok" => value})
  defp workspace_json(conn, {:error, _}), do: json(conn, %{"error" => "workspace_operation_failed"})

  defp workspace_download(conn, {:ok, %{name: name, source: source}}), do: Content.send(conn, name, source)
  defp workspace_download(conn, {:error, _}), do: json(conn, %{"error" => "workspace_operation_failed"})

  defp auth_fields(conn, payload),
    do: Map.merge(payload, %{"session" => conn.req_cookies[@session], "sudo" => conn.req_cookies[@sudo]})

  defp auth_response(conn, "logout", %{"ok" => true}) do
    conn |> clear_cookie(@session) |> clear_cookie(@sudo) |> json(%{"ok" => true})
  end

  defp auth_response(conn, _op, %{"ok" => %{"session" => session} = issued}) when is_binary(session) do
    conn |> cookie(@session, session, issued["expires_in"]) |> clear_cookie(@sudo) |> json(%{"ok" => %{"authenticated" => true}})
  end

  defp auth_response(conn, _op, %{"ok" => %{"sudo_token" => token, "expires_in" => seconds}})
       when is_binary(token) and is_integer(seconds) do
    conn |> cookie(@sudo, token, seconds) |> json(%{"ok" => %{"sudo" => true, "expires_in" => seconds}})
  end

  defp auth_response(conn, _, response), do: json(conn, response)

  defp cookie(conn, name, value, age) do
    opts = [secure: true, http_only: true, same_site: "Strict", path: "/"]
    opts = if is_integer(age), do: Keyword.put(opts, :max_age, age), else: opts
    put_resp_cookie(conn, name, value, opts)
  end

  defp clear_cookie(conn, name),
    do: delete_resp_cookie(conn, name, secure: true, http_only: true, same_site: "Strict", path: "/")

  defp stream(conn, request, rows) do
    last = Enum.reduce_while(rows, {:ok, conn, request["after"]}, fn row, {:ok, c, _} ->
      case chunk(c, ["id: ", Integer.to_string(row["id"]), "\ndata: ", Jason.encode!(row), "\n\n"]) do
        {:ok, c} -> {:cont, {:ok, c, row["id"]}}
        {:error, _} -> {:halt, {:closed, c}}
      end
    end)
    case last do
      {:closed, c} -> c
      {:ok, c, cursor} ->
        if rows == [] do
          case chunk(c, ": keepalive\n\n") do
            {:error, _} -> c
            {:ok, c} ->
              Process.sleep(1000)
              poll_events(c, Map.put(request, "after", cursor))
          end
        else
          poll_events(c, Map.put(request, "after", cursor))
        end
    end
  end

  defp poll_events(conn, request) do
    case IPC.request(:dialogue, request) do
      %{"ok" => more} when is_list(more) -> stream(conn, request, more)
      error ->
        chunk(conn, ["event: denied\ndata: ", Jason.encode!(error), "\n\n"])
        conn
    end
  end

  defp json(conn, response) do
    status = cond do
      response["error"] in ["session_required", "sudo_required", "events_denied"] -> 403
      response["error"] == "container_unavailable" -> 503
      response["error"] == "container_response_timeout" -> 504
      response["error"] in ["container_send_failed", "container_response_closed", "container_response_invalid", "container_response_failed"] -> 502
      Map.has_key?(response, "error") -> 400
      true -> 200
    end
    conn |> put_resp_content_type("application/json") |> send_resp(status, Jason.encode!(response))
  end

  defp static_dir, do: Application.app_dir(:curatorium_client, "priv/static")
end

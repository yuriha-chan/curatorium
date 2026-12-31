defmodule CuratoriumClient.WorkspaceAPITest do
  use ExUnit.Case, async: false
  import Plug.Test
  import Plug.Conn
  alias CuratoriumClient.Router

  setup do
    suffix = Base.url_encode64(:crypto.strong_rand_bytes(12), padding: false)
    root = Path.join(System.tmp_dir!(), "cu-workspace-" <> suffix)
    run = Path.join(System.tmp_dir!(), "cu-run-" <> suffix)
    File.mkdir_p!(Path.join(root, "notes"))
    File.write!(Path.join(root, "notes/a.txt"), "hello")
    auth_path = Path.join(run, "auth/auth.sock")
    File.mkdir_p!(Path.dirname(auth_path))
    {:ok, listener} = :gen_tcp.listen(0, [:binary, {:ifaddr, {:local, auth_path}},
      {:packet, :line}, {:active, false}])
    server = spawn(fn -> serve_auth(listener) end)
    previous = for key <- [:run, :workspace_root, :workspace_script] do
      {key, Application.fetch_env(:curatorium_client, key)}
    end
    Application.put_env(:curatorium_client, :run, run)
    Application.put_env(:curatorium_client, :workspace_root, root)
    Application.put_env(:curatorium_client, :workspace_script, Path.expand("../priv/workspace_fs.py", __DIR__))
    on_exit(fn ->
      Process.exit(server, :kill)
      :gen_tcp.close(listener)
      File.rm_rf!(run)
      File.rm_rf!(root)
      for {key, value} <- previous do
        case value do
          {:ok, v} -> Application.put_env(:curatorium_client, key, v)
          :error -> Application.delete_env(:curatorium_client, key)
        end
      end
    end)
    {:ok, root: root}
  end

  test "shared files require a session and changes require the exact origin", %{root: root} do
    unauthenticated = Router.call(conn(:get, "/api/workspace/list?path="), [])
    assert unauthenticated.status == 403
    assert Jason.decode!(unauthenticated.resp_body) == %{"error" => "session_required"}

    listed = Router.call(session_conn(:get, "/api/workspace/list?path="), [])
    assert listed.status == 200
    assert %{"ok" => [%{"name" => "notes", "directory" => true}]} = Jason.decode!(listed.resp_body)

    target = Path.join(root, "notes/upload.bin")
    rejected = conn(:put, "/api/workspace/file?path=notes/upload.bin", "abc")
      |> put_req_header("cookie", "__Host-curatorium-session=valid")
      |> put_req_header("content-type", "application/octet-stream")
      |> Router.call([])
    assert rejected.status == 400
    refute File.exists?(target)

    uploaded = conn(:put, "/api/workspace/file?path=notes/upload.bin", "abc")
      |> put_req_header("cookie", "__Host-curatorium-session=valid")
      |> put_req_header("origin", "https://curatorium.example")
      |> put_req_header("content-type", "application/octet-stream")
      |> Router.call([])
    assert uploaded.status == 200
    assert File.read!(target) == "abc"

    downloaded = Router.call(session_conn(:get, "/api/workspace/file?path=notes/upload.bin"), [])
    assert downloaded.status == 200
    assert get_resp_header(downloaded, "content-security-policy") == ["default-src 'none'; sandbox"]
    assert hd(get_resp_header(downloaded, "content-type")) |> String.split(";") |> hd() == "application/octet-stream"
    assert hd(get_resp_header(downloaded, "content-disposition")) =~ "attachment;"
    assert downloaded.resp_body == "abc"
  end

  test "shared file changes and downloads stay inside the workspace", %{root: root} do
    outside = Path.join(System.tmp_dir!(), "cu-outside-" <> Base.url_encode64(:crypto.strong_rand_bytes(8), padding: false))
    File.write!(outside, "secret")
    on_exit(fn -> File.rm_rf!(outside) end)
    File.ln_s!(outside, Path.join(root, "escape"))

    escaped = Router.call(session_conn(:get, "/api/workspace/file?path=escape"), [])
    assert escaped.status == 400
    assert Jason.decode!(escaped.resp_body) == %{"error" => "workspace_operation_failed"}
    parent = Router.call(session_conn(:get, "/api/workspace/list?path=../"), [])
    assert parent.status == 400

    changed = session_conn(:post, "/api/workspace/copy",
      Jason.encode!(%{"path" => "notes/a.txt", "to" => "notes/b.txt"}))
      |> put_req_header("origin", "https://curatorium.example")
      |> put_req_header("content-type", "application/json")
      |> Router.call([])
    assert changed.status == 200
    assert File.read!(Path.join(root, "notes/b.txt")) == "hello"

    moved = session_conn(:post, "/api/workspace/move",
      Jason.encode!(%{"path" => "notes/b.txt", "to" => "notes/c.txt"}))
      |> put_req_header("origin", "https://curatorium.example")
      |> put_req_header("content-type", "application/json")
      |> Router.call([])
    assert moved.status == 200
    assert File.exists?(Path.join(root, "notes/c.txt"))

    deleted = session_conn(:post, "/api/workspace/delete", Jason.encode!(%{"path" => "notes/c.txt"}))
      |> put_req_header("origin", "https://curatorium.example")
      |> put_req_header("content-type", "application/json")
      |> Router.call([])
    assert deleted.status == 200
    refute File.exists?(Path.join(root, "notes/c.txt"))

    archive = Router.call(session_conn(:get, "/api/workspace/zip?path=notes"), [])
    assert archive.status == 200
    assert String.starts_with?(archive.resp_body, "PK")
    assert hd(get_resp_header(archive, "content-disposition")) =~ ~s(filename="notes.zip")
  end

  defp session_conn(method, path, body \\ nil),
    do: conn(method, path, body) |> put_req_header("cookie", "__Host-curatorium-session=valid")

  defp serve_auth(listener) do
    case :gen_tcp.accept(listener) do
      {:ok, socket} ->
        case :gen_tcp.recv(socket, 0, 5_000) do
          {:ok, line} ->
            authenticated = case Jason.decode!(line) do
              %{"session" => "valid"} -> true
              _ -> false
            end
            :gen_tcp.send(socket, Jason.encode!(%{"ok" => %{"authenticated" => authenticated}}) <> "\n")
          _ -> :ok
        end
        :gen_tcp.close(socket)
        serve_auth(listener)
      {:error, _} -> :ok
    end
  end
end

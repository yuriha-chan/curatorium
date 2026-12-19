defmodule Curatorium.Runtime do
  alias Curatorium.{Gateway, Podman}

  def init do
    data = Path.expand(System.get_env("CURATORIUM_DATA", "data"))
    run = Path.expand(System.get_env("CURATORIUM_RUN") || Path.join(System.fetch_env!("XDG_RUNTIME_DIR"), "curatorium"))
    socket = System.get_env("CURATORIUM_PODMAN_SOCKET") || Path.join(System.fetch_env!("XDG_RUNTIME_DIR"), "podman/podman.sock")
    for dir <- [data, run], do: private_dir(dir)
    if byte_size(Path.join([run, String.duplicate("a", 24) <> "-" <> String.duplicate("a", 32), "s"])) > 107,
      do: raise("CURATORIUM_RUN path too long")
    if not Podman.rootless?(socket), do: raise("rootless Podman REST API required")
    %{data: data, run: run, socket: socket, gateways: %{}, status: %{}}
  end

  def private_dir(path) do
    File.mkdir_p!(path)
    %File.Stat{type: :directory} = File.lstat!(path)
    File.chmod!(path, 0o700)
    path
  end

  def reconcile(runtime, cfg) do
    desired = cfg["containers"]
    gateways = Enum.reduce(runtime.gateways, runtime.gateways, fn {{name, generation} = key, pid}, acc ->
      case desired[name] do
        %{"running" => true, "generation" => ^generation} -> acc
        _ ->
          GenServer.stop(pid)
          Map.delete(acc, key)
      end
    end)
    runtime = %{runtime | gateways: gateways}
    Enum.reduce(desired, runtime, fn {name, definition}, rt ->
      {status, rt} = reconcile_one(rt, cfg["instance"], name, definition)
      %{rt | status: Map.put(rt.status, name, status)}
    end)
  end

  defp reconcile_one(rt, instance, name, d) do
    pod_name = "cur-" <> instance <> "-" <> name
    case Podman.inspect_container(rt.socket, pod_name) do
      {:ok, 404, _} -> ensure_running(rt, instance, name, pod_name, d, false)
      {:ok, 200, %{"Config" => %{"Labels" => %{"curatorium.instance" => ^instance, "curatorium.generation" => gen}}, "State" => state}} ->
        cond do
          not d["running"] or gen != d["generation"] or not Map.has_key?(rt.gateways, {name, gen}) ->
            case Podman.remove(rt.socket, pod_name) do
              :ok -> ensure_running(rt, instance, name, pod_name, d, false)
              {:error, error} -> {error, rt}
            end
          true -> ensure_running(rt, instance, name, pod_name, d, if(state["Running"], do: :running, else: :created))
        end
      {:ok, 200, _} -> {"foreign_container_conflict", rt}
      _ -> {"podman_inspect_failed", rt}
    end
  end

  defp ensure_running(rt, _instance, _name, _pod_name, %{"running" => false}, _), do: {"stopped", rt}
  defp ensure_running(rt, instance, name, pod_name, d, exists) do
    generation = d["generation"]
    key = {name, generation}
    ipc = private_dir(Path.join(rt.run, name <> "-" <> generation))
    rt = case rt.gateways[key] do
      nil ->
        {:ok, pid} = Gateway.start_link({key, Path.join(ipc, "s")})
        %{rt | gateways: Map.put(rt.gateways, key, pid)}
      _ -> rt
    end
    result = case exists do
      :running -> :ok
      :created -> Podman.start(rt.socket, pod_name)
      false ->
        mounts = mounts(rt, name, d, ipc)
        with :ok <- Podman.create(rt.socket, pod_name, instance, generation, d["manifest"], mounts),
             :ok <- Podman.start(rt.socket, pod_name), do: :ok
    end
    {if(result == :ok, do: "running", else: elem(result, 1)), rt}
  end

  defp mounts(rt, name, d, ipc) do
    m = d["manifest"]
    code = private_dir(Path.join([rt.data, "code", name, d["generation"]]))
    for {filename, contents} <- m["files"] do
      file = Path.join(code, filename)
      case File.read(file) do
        {:ok, ^contents} -> :ok
        {:error, :enoent} ->
          File.write!(file, contents, [:exclusive])
          File.chmod!(file, 0o400)
        _ -> raise "managed code differs from approved definition"
      end
    end
    private = private_dir(Path.join([rt.data, "private", name]))
    mounts = [bind(code, "/curatorium/code", "ro", "Z"), bind(ipc, "/curatorium/ipc", "ro", "Z"),
      bind(private, "/data", "rw", "Z")]
    mounts = if m["shared"], do: mounts ++ [bind(private_dir(Path.join(rt.data, "shared")), "/shared", "rw", "z")], else: mounts
    if m["endpoint"] do
      endpoint = private_dir(Path.join(rt.run, m["endpoint"]))
      mounts ++ [bind(endpoint, "/curatorium/endpoint", "rw", "Z")]
    else
      mounts
    end
  end

  defp bind(source, dest, mode, label) do
    %{"source" => source, "destination" => dest, "type" => "bind",
      "options" => ["rbind", mode, "nosuid", "nodev", "noexec", label]}
  end
end

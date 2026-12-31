defmodule Curatorium.Runtime do
  use GenServer
  alias Curatorium.{AdminReadiness, Gateway, Podman, Policy}

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)
  def data_dir, do: Path.expand(System.get_env("CURATORIUM_DATA", "data"))

  def run_dir, do: Path.expand(System.get_env("CURATORIUM_RUN") || Path.join(System.fetch_env!("XDG_RUNTIME_DIR"), "curatorium"))
  def socket_path, do: System.get_env("CURATORIUM_PODMAN_SOCKET") || Path.join(System.fetch_env!("XDG_RUNTIME_DIR"), "podman/podman.sock")

  def runtimes do
    path = System.get_env("CURATORIUM_RUNTIMES") || Path.join(data_dir(), "runtimes.json")
    bindings = File.read!(path) |> Jason.decode!()
    true = is_map(bindings) and Enum.all?(bindings, fn {name,id} ->
      Policy.name?(name) and is_binary(id) and Regex.match?(~r/\Asha256:[0-9a-f]{64}\z/,id)
    end)
    bindings
  end

  def init(_) do
    data = data_dir()
    run = run_dir()
    socket = socket_path()
    for dir <- [data, run], do: private_dir(dir)
    if byte_size(Path.join([run, String.duplicate("a", 32), "s"])) > 107,
      do: raise("CURATORIUM_RUN path too long")
    unless System.get_env("CURATORIUM_MOUNT_HELPER") && File.regular?(System.fetch_env!("CURATORIUM_MOUNT_HELPER")),
      do: raise("Curatorium requires bin/curatorium to initialize the rootless workspace mount namespace")
    :ok = prepare_workspace(data)
    connection = case Podman.connect(socket) do
      {:ok, connection} -> connection
      {:error, reason} -> raise("rootless Podman REST API required (#{socket}): #{reason}")
    end
    {:ok, %{data: data, run: run, podman: connection, gateways: %{}, launched: MapSet.new(),
      releases: MapSet.new(), proxy_entry: nil}}
  end

  def handle_cast({:reconcile, core, plan, cfg}, runtime) do
    runtime = Map.put(runtime, :job, {core, plan})
    {runtime, statuses} = if current?(runtime), do: reconcile(runtime, cfg), else: {runtime, %{}}
    if cfg["verify_admin"] == true do
      send(core, {:admin_readiness, plan, admin_readiness(runtime.run, statuses)})
    end
    send(core, {:runtime_finished, plan})
    {:noreply, Map.delete(runtime, :job)}
  end

  defp current?(%{job: {core, plan}}), do: GenServer.call(core, {:runtime_current, plan}, :infinity)
  defp current(rt), do: if(current?(rt), do: :ok, else: {:error, "reconciling"})

  defp admin_readiness(run, statuses) do
    root = Map.get(statuses, "root", "reconciling")
    auth = Map.get(statuses, "auth", "reconciling")
    case {root, auth} do
      {"running", "running"} -> AdminReadiness.check(run)
      {status, _} when status != "running" -> {:error, status}
      {_, status} -> {:error, status}
    end
  end

  def private_dir(path) do
    File.mkdir_p!(path)
    %File.Stat{type: :directory} = File.lstat!(path)
    File.chmod!(path, 0o700)
    path
  end

  defp reconcile(runtime, cfg) do
    desired = Policy.containers(cfg)
    {runtime, names} = if cfg["verify_admin"] == true do
      {runtime, ~w(root auth)}
    else
      {reconcile_retired(runtime, cfg), Map.keys(desired)}
    end
    Enum.reduce_while(names, {runtime, %{}}, fn name, {rt, statuses} ->
      if current?(rt) do
        {status, rt} = case desired[name] do
          nil -> {"not_defined", rt}
          definition -> reconcile_name(rt, cfg, name, definition)
        end
        {core, plan} = rt.job
        send(core, {:runtime_status, plan, name, status})
        {:cont, {rt, Map.put(statuses, name, status)}}
      else
        {:halt, {rt, statuses}}
      end
    end)
  end

  defp reconcile_name(rt, cfg, name, definition) do
    proxy = proxy_enabled?(cfg, name)
    definition = if MapSet.member?(cfg["sleep_stopped"], definition["storage"]),
      do: Map.put(definition, "running", false), else: definition
    {effective, build_status} = effective_definition(definition, cfg["build_results"], cfg["runtime_bindings"])
    {status, rt} = reconcile_one(rt, cfg["instance"], name, effective, proxy)
    status = if status == "stopped" and build_status != nil, do: build_status, else: status
    {status, rt}
  end

  defp reconcile_retired(rt, cfg) do
    Enum.reduce_while(cfg["retired"], rt, fn {storage, d}, rt ->
      if current?(rt) do
        {core, {epoch, _}} = rt.job
        {result, rt} = retire(rt, cfg["instance"], storage, d)
        send(core, {:instance_removed, epoch, storage, result})
        {:cont, rt}
      else
        {:halt, rt}
      end
    end)
  end

  defp retire(rt, instance, storage, d) do
    pod_name = "cur-" <> instance <> "-" <> storage
    case Podman.inspect_container(rt.podman, pod_name) do
      {:ok, 404, _} ->
        retire_cleanup(stop_gateways(rt, storage), storage, d)
      {:ok, 200, %{"Config" => %{"Labels" => %{"curatorium.instance" => ^instance, "curatorium.storage" => ^storage, "curatorium.generation" => gen}}}} ->
        case current(rt) do
          :ok ->
            case Podman.remove(rt.podman, pod_name) do
              :ok ->
                rt = rt |> add_release(storage, gen) |> stop_gateways(storage)
                retire_cleanup(rt, storage, d)
              {:error, reason} -> {{:error, reason}, rt}
            end
          {:error, reason} -> {{:error, reason}, rt}
        end
      _ ->
        {{:error, "instance_removal_failed"}, rt}
    end
  end

  defp retire_cleanup(rt, storage, d) do
    rt = add_release(rt, storage, d["generation"])
    case release_pending(rt, storage) do
      {:error, reason, rt} -> {{:error, reason}, rt}
      {:ok, rt} ->
        rt = drop_launched(rt, storage)
        case current(rt) do
          :ok ->
            case File.rm_rf(Path.join([rt.data, "private", storage])) do
              {:ok, _} -> {:ok, rt}
              _ -> {{:error, "instance_removal_failed"}, rt}
            end
          {:error, reason} -> {{:error, reason}, rt}
        end
    end
  end

  def effective_definition(definition, build_results, runtimes) do
    result = build_results[definition["revision"]]
    cond do
      definition["manifest"]["build"] == nil ->
        case runtimes[definition["manifest"]["runtime"]] do
          nil -> {Map.put(definition, "running", false), "runtime_not_available"}
          image -> {put_in(definition, ["manifest", "image"], image), nil}
        end
      result && result["image"] -> {put_in(definition, ["manifest", "image"], result["image"]), nil}
      true -> {Map.put(definition, "running", false), if(result, do: "build_failed", else: "building")}
    end
  end

  # A grant to the HTTP service is the only switch. No additional manifest
  # privilege, host port, or IP network is required on the calling container.
  def proxy_enabled?(cfg, name) do
    name != "http" and "basic" in Policy.connection_scopes(cfg, name, "http")
  end

  defp proxy_entry(rt) do
    case rt.proxy_entry do
      nil ->
        dir = private_dir(Path.join(rt.data, "runtime"))
        source = Application.app_dir(:curatorium, "priv/proxy_entry.c")
        tmp = Path.join(dir, "proxy-entry-" <> Curatorium.Policy.token())
        output = Path.join(dir, "proxy-entry")
        case System.cmd("cc", ["-O2", "-static", "-pthread", "-Wall", "-Wextra", "-Werror", source, "-o", tmp], stderr_to_stdout: true) do
          {_, 0} ->
            File.chmod!(tmp, 0o500)
            File.rename!(tmp, output)
            {:ok, output, %{rt | proxy_entry: output}}
          {message, _} ->
            File.rm(tmp)
            require Logger
            Logger.error("HTTP proxy adapter compilation failed: " <> message)
            {:error, "proxy_adapter_build_failed", rt}
        end
      path -> {:ok, path, rt}
    end
  rescue
    error in [ErlangError, File.Error] ->
      require Logger
      Logger.error("HTTP proxy adapter unavailable: " <> Exception.message(error))
      {:error, "proxy_adapter_build_failed", rt}
  end

  defp reconcile_one(rt, instance, name, %{"running" => true} = d, true) do
    # Build before removing an existing container, so a missing host compiler
    # cannot cause an otherwise running service to be stopped.
    case proxy_entry(rt) do
      {:ok, path, rt} -> reconcile_container(rt, instance, name, d, path)
      {:error, error, rt} -> {error, rt}
    end
  end
  defp reconcile_one(rt, instance, name, d, _proxy), do: reconcile_container(rt, instance, name, d, nil)

  defp reconcile_container(rt, instance, name, d, proxy_entry) do
    proxy = proxy_entry != nil
    pod_name = "cur-" <> instance <> "-" <> d["storage"]
    storage = d["storage"]
    case Podman.inspect_container(rt.podman, pod_name) do
      {:ok, 404, _} ->
        rt = rt |> add_release(storage, d["generation"]) |> stop_gateways(storage)
        finish_replacement(rt, instance, name, pod_name, d, proxy_entry)
      {:ok, 200, %{"Config" => %{"Labels" => %{"curatorium.instance" => ^instance, "curatorium.storage" => ^storage, "curatorium.generation" => gen} = labels}, "State" => state}} ->
        if d["running"] and gen == d["generation"] and
             (labels["curatorium.http-proxy"] == "true") == proxy and
             Map.has_key?(rt.gateways, {storage, gen}) and state["Running"] do
          ensure_running(rt, instance, name, pod_name, d, :running, proxy_entry)
        else
          replace_container(rt, instance, name, pod_name, d, gen, proxy_entry)
        end
      {:ok, 200, _} -> {"foreign_container_conflict", rt}
      {:error, reason} -> {reason, rt}
      _ -> {"podman_inspect_failed", rt}
    end
  end

  defp replace_container(rt, instance, name, pod_name, d, gen, proxy_entry) do
    with :ok <- current(rt),
         :ok <- Podman.remove(rt.podman, pod_name) do
      storage = d["storage"]
      rt = rt |> add_release(storage, gen) |> stop_gateways(storage)
      finish_replacement(rt, instance, name, pod_name, d, proxy_entry)
    else
      {:error, reason} -> {reason, rt}
    end
  end

  defp finish_replacement(rt, instance, name, pod_name, d, proxy_entry) do
    storage = d["storage"]
    case release_pending(rt, storage) do
      {:error, reason, rt} -> {reason, rt}
      {:ok, rt} ->
        cond do
          not d["running"] ->
            {"stopped", drop_launched(rt, storage)}
          MapSet.member?(rt.launched, {storage, d["generation"]}) ->
            case current(rt) do
              :ok ->
                {core, plan} = rt.job
                case GenServer.call(core, {:runtime_renew_generation, plan, name, d["generation"]}, :infinity) do
                  {:ok, id} ->
                    rt = drop_launched(rt, storage)
                    ensure_running(rt, instance, name, pod_name, Map.put(d, "generation", id), false, proxy_entry)
                  {:error, reason} -> {reason, rt}
                end
              {:error, reason} -> {reason, rt}
            end
          true ->
            rt = drop_launched(rt, storage)
            ensure_running(rt, instance, name, pod_name, d, false, proxy_entry)
        end
    end
  end

  defp ensure_running(rt, _instance, _name, _pod_name, %{"running" => false}, _, _), do: {"stopped", rt}
  defp ensure_running(rt, instance, name, pod_name, d, exists, proxy_entry) do
    if current?(rt), do: ensure_current_running(rt, instance, name, pod_name, d, exists, proxy_entry), else: {"reconciling", rt}
  end
  defp ensure_current_running(rt, instance, name, pod_name, d, exists, proxy_entry) do
    generation = d["generation"]
    key = {d["storage"], generation}
    ipc = private_dir(Path.join(rt.run, generation))
    rt = case rt.gateways[key] do
      nil ->
        {:ok, pid} = Gateway.start_link({{name, generation}, Path.join(ipc, "s")})
        %{rt | gateways: Map.put(rt.gateways, key, pid)}
      _ -> rt
    end
    result = case exists do
      :running -> :ok
      false ->
        with {:ok, mounts} <- mounts(rt, name, d, ipc) do
          mounts = if proxy_entry do
            # The fixed, statically linked adapter must be executable.
            # Approved code, shared storage and IPC retain their noexec policy.
            mounts ++ [%{"source" => proxy_entry, "destination" => "/curatorium/proxy-entry",
              "type" => "bind", "options" => ["bind", "ro", "nosuid", "nodev", "z"]}]
          else
            mounts
          end
          with :ok <- current(rt),
               :ok <- Podman.verify_image(rt.podman, d["manifest"]["image"]),
               :ok <- current(rt),
               :ok <- Podman.create(rt.podman, pod_name, instance, generation, d["manifest"], mounts, proxy_entry != nil, Map.take(d, ~w(type instance storage))),
               :ok <- current(rt),
               :ok <- Podman.start(rt.podman, pod_name), do: :ok
        end
    end
    rt = if result == :ok, do: %{rt | launched: MapSet.put(rt.launched, key)}, else: rt
    {if(result == :ok, do: "running", else: elem(result, 1)), rt}
  end

  defp stop_gateways(rt, storage) do
    Enum.reduce(rt.gateways, rt, fn
      {{^storage, generation} = key, pid}, rt ->
        try do
          GenServer.stop(pid)
        catch
          :exit, :noproc -> :ok
          :exit, {:noproc, _} -> :ok
        end
        add_release(%{rt | gateways: Map.delete(rt.gateways, key)}, storage, generation)
      _, rt -> rt
    end)
  end

  defp add_release(rt, storage, generation) do
    if is_binary(generation) and Regex.match?(~r/\A[0-9a-f]{32}\z/, generation) do
      %{rt | releases: MapSet.put(rt.releases, {storage, generation})}
    else
      rt
    end
  end

  defp release_pending(rt, storage) do
    pending = for {^storage, generation} <- MapSet.to_list(rt.releases), do: generation
    Enum.reduce_while(pending, {:ok, rt}, fn generation, {:ok, rt} ->
      case current(rt) do
        :ok ->
          case release_workspace(rt, generation) do
            :ok -> {:cont, {:ok, %{rt | releases: MapSet.delete(rt.releases, {storage, generation})}}}
            {:error, reason} -> {:halt, {:error, reason, rt}}
          end
        {:error, reason} ->
          {:halt, {:error, reason, rt}}
      end
    end)
  end

  defp drop_launched(rt, storage) do
    %{rt | launched: MapSet.reject(rt.launched, fn {id, _} -> id == storage end)}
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
    private = private_dir(Path.join([rt.data, "private", d["storage"]]))
    mounts = [bind(code, "/curatorium/code", "ro", "Z"), bind(ipc, "/curatorium/ipc", "ro", "Z"),
      bind(private, "/data", "rw", "Z", "exec")]
    with {:ok, shared} <- stage_workspace(rt, d) do
      mounts = mounts ++ shared
      if m["endpoint"] do
        endpoint = private_dir(Path.join(rt.run, m["endpoint"]))
        {:ok, mounts ++ [bind(endpoint, "/curatorium/endpoint", "rw", "Z")]}
      else
        {:ok, mounts}
      end
    end
  end

  defp prepare_workspace(data) do
    # Only the host owns the workspace root; its child directories can be
    # changed by dialogue. mkdir is nonrecursive and never traverses a child.
    root = private_dir(Path.join(data, "workspace"))
    for name <- ~w(context context/common workspace attachment project conversation) do
      case File.mkdir(Path.join(root, name)) do
        :ok -> :ok
        {:error, :eexist} -> :ok
        error -> raise "workspace initialization failed: #{inspect(error)}"
      end
    end
    :ok
  end

  defp stage_workspace(rt, d) do
    rules = Policy.workspace_mounts(d)
    if map_size(rules) == 0 do
      {:ok, []}
    else
      base = private_dir(Path.join([rt.run, "mounts", d["generation"]]))
      helper = System.fetch_env!("CURATORIUM_MOUNT_HELPER")
      Enum.reduce_while(Enum.sort(rules), {:ok, []}, fn {path, mode}, {:ok, acc} ->
        source = if path == "", do: "workspace", else: "workspace/" <> path
        dest = if path == "", do: "/shared", else: "/shared/" <> path
        stage = Path.join(base, Base.encode16(:crypto.hash(:sha256, path), case: :lower))
        result = case File.lstat(stage) do
          {:error, :enoent} -> System.cmd(helper, ["stage", rt.data, source, stage], stderr_to_stdout: true)
          {:ok, %File.Stat{type: :directory}} -> System.cmd("mountpoint", ["-q", stage], stderr_to_stdout: true)
          _ -> {"invalid staging path", 1}
        end
        case result do
          {_, 0} -> {:cont, {:ok, [bind(stage, dest, mode, "z") | acc]}}
          {error, _} ->
            require Logger
            Logger.error("Workspace mount rejected: " <> error)
            {:halt, {:error, "workspace_mount_rejected"}}
        end
      end)
    end
  end

  defp release_workspace(rt, generation) do
    if is_binary(generation) and Regex.match?(~r/\A[0-9a-f]{32}\z/, generation) do
      dir = Path.join([rt.run, "mounts", generation])
      helper = System.fetch_env!("CURATORIUM_MOUNT_HELPER")
      case File.ls(dir) do
        {:ok, names} ->
          released = Enum.all?(names, fn name ->
            match?({_, 0}, System.cmd(helper, ["release", Path.join(dir, name)], stderr_to_stdout: true))
          end)
          if released and match?(:ok, File.rmdir(dir)), do: :ok, else: {:error, "mount_release_failed"}
        {:error, :enoent} -> :ok
        _ -> {:error, "mount_release_failed"}
      end
    else
      :ok
    end
  end

  defp bind(source, dest, mode, label, execution \\ "noexec") do
    %{"source" => source, "destination" => dest, "type" => "bind",
      "options" => ["rbind", mode, "nosuid", "nodev", execution, label]}
  end
end

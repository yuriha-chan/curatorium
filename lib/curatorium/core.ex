defmodule Curatorium.Core do
  use GenServer
  require Logger
  alias Curatorium.{Store, Policy, Runtime, Gateway, Relay, Build, ConfigGit, Snapshot}

  @admin_update_timeout 60
  @sleep_grace_ms :timer.hours(1)

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  def init(_) do
    db = Store.open(Path.join(Runtime.data_dir(), "curatorium.sqlite3"))
    {epoch, cfg} = load_config(db)
    repo = ConfigGit.open(Path.join(Runtime.data_dir(), "config.git"))
    head = case Store.query(db, "SELECT commit_hash FROM config_head WHERE id=1") do
      [[head]] ->
        true = ConfigGit.read(repo, head) == Snapshot.files(cfg)
        head
      [] ->
        parents = case {System.get_env("CURATORIUM_INITIAL_BUNDLE"), System.get_env("CURATORIUM_INITIAL_COMMIT")} do
          {nil,nil} -> []
          {bundle,id} when is_binary(bundle) and is_binary(id) ->
            :ok = ConfigGit.import(repo,File.read!(bundle),id)
            # The trusted host bootstrap may differ only in its deployment origin.
            distributed = ConfigGit.read(repo,id)
            local = Snapshot.files(cfg)
            origin_path = "containers/auth/src/auth_config.json"
            true = Map.delete(distributed,origin_path) == Map.delete(local,origin_path)
            [id]
          _ -> raise "both initial bundle and commit must be provided"
        end
        head = ConfigGit.commit(repo, Snapshot.files(cfg), parents, "Initial configuration")
        Store.query(db, "INSERT INTO config_head VALUES(1,?)", [head])
        head
    end
    ConfigGit.publish(repo, head)
    bindings = Runtime.runtimes()
    cfg = bind_runtimes(cfg, bindings)
    cfg = update_in(cfg["containers"], fn containers ->
      Map.new(containers, fn {name, d} -> {name, if(d["running"], do: Map.put(d, "generation", Policy.token()), else: d)} end)
    end)
    Store.transaction(db, fn ->
      Store.query(db, "UPDATE config SET document=? WHERE id=1", [Jason.encode!(cfg)])
      Store.record_task_revisions(db, epoch, cfg, repo, head)
      Store.query(db, "UPDATE container_sleep SET deadline=NULL")
    end)
    results = Map.new(for {_, d} <- cfg["types"], [result] <- Store.query(db, "SELECT result FROM builds WHERE revision=?", [d["revision"]]), do: {d["revision"], Jason.decode!(result)})
    state = %{db: db, repo: repo, head: head, epoch: epoch, cfg: cfg, build_jobs: %{}, build_results: results, runtime: %{status: %{}, inflight: nil}, offers: %{}, waiting: %{}, relays: %{}}
    update = case Store.query(db, "SELECT document FROM admin_update WHERE id=1") do
      [[document]] -> Jason.decode!(document)
      [] -> nil
    end
    send(self(), :tick)
    {:ok, state |> Map.put(:admin_update, update) |> sync_sleep()}
  end

  defp bind_runtimes(cfg, bindings) do
    Enum.reduce(cfg["types"], cfg, fn {name, d}, acc ->
      names = Build.runtime_names(d["manifest"])
      if Map.take(cfg["runtime_bindings"] || %{}, names) != Map.take(bindings, names) do
        put_in(acc, ["types", name, "revision"], Policy.token())
      else
        acc
      end
    end) |> Map.put("runtime_bindings", bindings)
  end

  defp load_config(db) do
    case Store.query(db, "SELECT epoch, document FROM config WHERE id=1") do
      [[epoch, doc]] -> {epoch, Policy.normalize_access(Jason.decode!(doc))}
      [] ->
        input = System.fetch_env!("CURATORIUM_BOOTSTRAP") |> File.read!() |> Jason.decode!()
        cfg = Map.put(Policy.empty(), "instance", String.slice(Policy.token(), 0, 12))
        cfg = Enum.reduce(input["manifests"], cfg, fn m, acc ->
          {:ok, acc} = Policy.apply_change(acc, %{"action" => "define", "manifest" => m})
          {:ok, acc} = Policy.apply_change(acc, %{"action" => "state", "name" => m["name"], "running" => true})
          acc
        end)
        true = Policy.active?(cfg, "root")
        {:ok, cfg} = Policy.apply_change(cfg, %{"action" => "privilege", "name" => "root", "privileges" => Policy.privileges()})
        cfg = Enum.reduce(input["changes"], cfg, fn c, acc ->
          true = c["action"] in ["define_subtype", "access", "message_access", "scheduler", "privilege", "hooks", "instantiate", "destroy_instance"]
          {:ok, acc} = Policy.apply_change(acc, c)
          acc
        end)
        Store.transaction(db, fn ->
          Store.query(db, "INSERT INTO config VALUES(1,0,?)", [Jason.encode!(cfg)])
        Store.audit(db, "$host", "bootstrap", %{"instance" => cfg["instance"]})
        end)
        {0, cfg}
    end
  end

  defp ok(value \\ true), do: %{"ok" => value}
  defp err(reason), do: %{"error" => reason}
  defp now, do: System.system_time(:second)

  defp actor?(s, {name, generation}) do
    case s.cfg["containers"][name] do
      %{"running" => true, "generation" => ^generation} -> true
      _ -> false
    end
  end

  def handle_call({:rpc,{name,_}=actor,%{"op"=>"remote_import","name"=>n,"registration"=>registration,"commit"=>id,"bundle"=>encoded}},from,s)
      when is_binary(n) and is_binary(encoded) do
    if actor?(s,actor) and Policy.privileged?(s.cfg,name,"remote:import") and ConfigGit.oid?(id) and
       Store.query(s.db,"SELECT registration FROM remotes WHERE name=?",[n]) == [[registration]] do
      core = self()
      {:ok,_} = Task.Supervisor.start_child(Curatorium.BuildSupervisor,fn ->
        result = case Base.decode64(encoded) do
          {:ok,bundle} -> ConfigGit.import(s.repo,bundle,id)
          _ -> {:error,"invalid_remote_bundle"}
        end
        send(core,{:remote_import_finished,actor,from,n,registration,id,result})
      end)
      {:noreply,s}
    else
      {:reply,err("remote_import_denied"),s}
    end
  end

  def handle_call({:rpc, {name, _} = actor, request}, _from, s) do
    if actor?(s, actor) do
      {result, s} = rpc(s, name, request)
      s = if request["op"] in ["send", "schedule_decision"], do: sync_sleep(s), else: s
      {:reply, result, s}
    else
      {:reply, err("inactive_identity"), s}
    end
  end

  def handle_call({:sleep, {name, _} = actor, request, sock}, _, s) do
    {result, s} = if actor?(s, actor), do: rpc(s, name, request), else: {err("inactive_identity"), s}
    Gateway.send_json(sock, result)
    {:reply, :ok, s}
  end

  def handle_call({:stream, {name, _} = actor, request, sock}, _, s) do
    s = cond do
      actor?(s, actor) -> stream(s, name, request, sock)
      build_actor?(s, actor) and request["op"] == "connect" and Policy.target(request["to"]) == "http" ->
        stream(s, name, request, sock)
      true -> reject_socket(s, sock, "inactive_identity")
    end
    {:reply, :ok, s}
  end

  def handle_call({:runtime_current, plan}, _, s), do: {:reply, plan == runtime_plan(s), s}

  def handle_call({:runtime_renew_generation, plan, name, generation}, _, s) do
    if plan == runtime_plan(s) and actor?(s, {name, generation}) do
      new_id = Policy.token()
      cfg = put_in(s.cfg, ["containers", name, "generation"], new_id)
      Store.query(s.db, "UPDATE config SET document=? WHERE id=1", [Jason.encode!(cfg)])
      next = close_invalid_streams(s, %{s | cfg: cfg})
      {:reply, {:ok, new_id}, next}
    else
      {:reply, {:error, "reconciling"}, s}
    end
  end

  def handle_info({:remote_import_finished,{name,_}=actor,from,n,registration,id,result},s) do
    response = if result==:ok and actor?(s,actor) and Policy.privileged?(s.cfg,name,"remote:import") and
       Store.query(s.db,"SELECT registration FROM remotes WHERE name=?",[n]) == [[registration]] do
      Store.transaction(s.db, fn ->
        Store.query(s.db, """
        INSERT OR IGNORE INTO remote_fetches(registration,commit_hash)
        SELECT registration,commit_hash FROM remotes WHERE registration=? AND commit_hash IS NOT NULL
        UNION ALL SELECT ?,?
        """, [registration, registration, id])
        Store.query(s.db,"UPDATE remotes SET commit_hash=? WHERE name=? AND registration=?",[id,n,registration])
        Store.audit(s.db,name,"remote_fetched",%{"name"=>n,"commit"=>id})
      end)
      ok(id)
    else
      err("remote_import_failed")
    end
    GenServer.reply(from,response)
    {:noreply,s}
  end

  def handle_info(:tick, s) do
    s = expire_admin_update(s)
    schedule(s)
    s = s |> sync_sleep() |> expire_sleep()
    Process.send_after(self(), :tick, 5_000)
    {:noreply, s |> request_builds() |> request_reconcile()}
  end

  def handle_info(:reconcile, s), do: {:noreply, s |> request_builds() |> request_reconcile()}
  def handle_info({:runtime_status, plan, name, status}, s) do
    if s.runtime.inflight == plan and plan == runtime_plan(s) do
      {:noreply, put_in(s.runtime.status[name], status)}
    else
      {:noreply, s}
    end
  end
  def handle_info({:admin_readiness, {epoch, _} = plan, result}, s) do
    if s[:admin_update] && plan == runtime_plan(s) do
      s = case result do
        :ok ->
          next = expire_admin_update(s)
          if next.epoch == epoch, do: finish_admin_update(next), else: next
        {:error, reason} ->
          update = Map.put(s.admin_update, "failure", reason)
          if update != s.admin_update, do: save_admin_update(s.db, update)
          expire_admin_update(%{s | admin_update: update})
      end
      {:noreply, s}
    else
      {:noreply, s}
    end
  end

  def handle_info({:runtime_finished, plan}, s) do
    if s.runtime.inflight == plan do
      s = put_in(s.runtime.inflight, nil)
      {:noreply, if(plan == runtime_plan(s), do: s, else: request_reconcile(s))}
    else
      {:noreply, s}
    end
  end
  def handle_info({ref, result}, s) when is_reference(ref) do
    if job = Map.get(s.build_jobs, ref) do
      Process.demonitor(ref, [:flush])
      {:noreply, finish_build(s, ref, job, result)}
    else
      {:noreply, s}
    end
  end
  def handle_info({:DOWN, ref, :process, _pid, _reason}, s) do
    if job = Map.get(Map.get(s, :build_jobs, %{}), ref) do
      {:noreply, finish_build(s, ref, job, {:error, "build_worker_failed"})}
    else
      case Map.pop(s.relays, ref) do
        {nil, _} -> {:noreply, s}
        {{_, source, target}, relays} ->
          {:noreply, %{s | relays: relays} |> expire_sleep(source) |> expire_sleep(target)}
      end
    end
  end
  def handle_info({:instance_removed, epoch, storage, :ok}, s) when epoch == s.epoch do
    Store.query(s.db, "DELETE FROM activity_parents WHERE storage=?", [storage])
    cfg = Map.update!(s.cfg, "retired", &Map.delete(&1, storage))
    Store.query(s.db, "UPDATE config SET document=? WHERE id=1", [Jason.encode!(cfg)])
    {:noreply, %{s | cfg: cfg, runtime: %{s.runtime | status: Map.delete(s.runtime.status, "$retired/" <> storage)}}}
  end
  def handle_info({:instance_removed, epoch, storage, error}, s) when epoch == s.epoch do
    if s.cfg["retired"][storage] do
      status = if error == :ok, do: "removed", else: "removal_failed"
      {:noreply, put_in(s.runtime.status["$retired/" <> storage], status)}
    else
      {:noreply, s}
    end
  end
  def handle_info({:instance_removed, _, _, _}, s), do: {:noreply, s}

  def handle_info({:tcp_closed, sock}, s), do: {:noreply, forget_socket(s, sock)}
  def handle_info({:tcp_error, sock, _}, s) do
    :gen_tcp.close(sock)
    {:noreply, forget_socket(s, sock)}
  end
  def handle_info({:tcp, sock, _}, s) do
    :gen_tcp.close(sock)
    {:noreply, forget_socket(s, sock)}
  end

  defp request_builds(s) do
    types = if Map.get(s, :admin_update), do: Map.take(s.cfg["types"], ~w(root auth)), else: s.cfg["types"]
    Enum.reduce(types, s, fn {type, d}, acc ->
      revision = d["revision"]
      manifest = d["manifest"]
      if manifest["build"] && not Map.has_key?(acc.build_results, revision) &&
         not Enum.any?(acc.build_jobs, fn {_, j} -> j.revision == revision end) do
        id = Policy.token()
        task = Task.Supervisor.async_nolink(Curatorium.BuildSupervisor, fn -> Build.run(type, id, manifest, s.cfg["runtime_bindings"]) end)
        event = Store.event(acc.db, type, "activity", "イメージをビルド: " <> type, "start", nil, revision)
        job = %{type: type, revision: revision, id: id, network: manifest["build"]["network"], event: event}
        put_in(acc.build_jobs[task.ref], job)
      else
        acc
      end
    end)
  end

  defp finish_build(s, ref, job, result) do
    result = case result do
      {:ok, image} -> %{"image" => image}
      {:error, reason} -> %{"error" => reason}
    end
    result = Map.put(result, "job", job.id)
    next = %{s | build_jobs: Map.delete(s.build_jobs, ref)}
    next = close_invalid_streams(s, next)
    if s.cfg["types"][job.type]["revision"] == job.revision do
      Store.query(s.db, "INSERT INTO builds VALUES(?,?)", [job.revision, Jason.encode!(result)])
      Store.event(s.db, job.type, "activity", "イメージのビルド: " <> job.type,
        if(result["image"], do: "done", else: "error"), job.event, job.id)
      send(self(), :reconcile)
      put_in(next.build_results[job.revision], result)
    else
      Store.event(s.db, job.type, "activity", "定義変更によりビルド結果を不採用: " <> job.type, "done", job.event, job.id)
      next
    end
  end

  defp build_actor?(s, {name, id}) do
    Enum.any?(Map.get(s, :build_jobs, %{}), fn {_, job} ->
      job.network and name == job.type <> "/$build" and id == job.id &&
        s.cfg["types"][job.type]["revision"] == job.revision
    end)
  end
  defp stream_identity(s, name) do
    case Policy.identity(s.cfg, name) do
      nil ->
        Enum.find_value(Map.get(s, :build_jobs, %{}), fn {_, job} ->
          if build_actor?(s, {name, job.id}), do: %{"type" => job.type, "instance" => "$build", "subtype" => nil, "id" => job.id}
        end)
      identity -> identity
    end
  end
  defp connection_scopes(s, name, target) do
    cond do
      not Policy.active?(s.cfg, target) -> []
      target == "http" and stream_identity(s, name) != nil and not Map.has_key?(s.cfg["containers"], name) -> Enum.filter(["basic"], &(&1 in Policy.service_scopes(Policy.container(s.cfg, target)["manifest"])))
      true -> Policy.connection_scopes(s.cfg, name, target)
    end
  end
  defp connection_allowed?(s, name, target), do: connection_scopes(s, name, target) != []
  defp access_metadata(cfg) do
    Enum.map(cfg["access"], fn
      [from, to, ["basic"]] -> [from, to]
      edge -> edge
    end)
  end


  defp runtime_plan(s), do: {s.epoch, s.runtime[:sleep_revision]}

  defp request_reconcile(%{runtime: %{inflight: nil}} = s) do
    plan = runtime_plan(s)
    cfg = s.cfg |> Map.put("build_results", s.build_results) |> Map.put("sleep_stopped", parked(s[:sleep] || %{}))
    cfg = if Map.get(s, :admin_update), do: Map.put(cfg, "verify_admin", true), else: cfg
    GenServer.cast(Runtime, {:reconcile, self(), plan, cfg})
    put_in(s.runtime.inflight, plan)
  end
  defp request_reconcile(s), do: s

  defp configuration_committed(s, cfg, epoch) do
    next = %{s | cfg: cfg, epoch: epoch}
    next = if Map.has_key?(next, :build_results), do: %{next | build_results: Map.take(next.build_results, Enum.map(cfg["types"], fn {_, d} -> d["revision"] end))}, else: next
    next = close_invalid_streams(s, next)
    status = Map.new(cfg["containers"], fn {name, _definition} ->
      unchanged = Policy.container(s.cfg, name) == Policy.container(cfg, name) and
        Runtime.proxy_enabled?(s.cfg, name) == Runtime.proxy_enabled?(cfg, name)
      {name, if(unchanged, do: Map.get(s.runtime.status, name, "reconciling"), else: "reconciling")}
    end)
    send(self(), :reconcile)
    sync_sleep(%{next | runtime: %{s.runtime | status: status}})
  end

  defp parked(sleep), do: MapSet.new(for {storage, nil} <- sleep, do: storage)

  defp sync_sleep(s) do
    sleep = Map.new(Store.query(s.db, "SELECT storage,deadline FROM container_sleep"), &List.to_tuple/1)
    previous = s[:sleep] || %{}
    if sleep == previous do
      s
    else
      before = parked(previous)
      after_stop = parked(sleep)
      s = Map.put(s, :sleep, sleep)
      if before == after_stop do
        s
      else
        status = Enum.reduce(s.cfg["containers"], s.runtime.status, fn {name, d}, status ->
          storage = d["storage"]
          changed = MapSet.member?(before, storage) != MapSet.member?(after_stop, storage)
          if d["running"] and changed, do: Map.put(status, name, "reconciling"), else: status
        end)
        send(self(), :reconcile)
        %{s | runtime: Map.merge(s.runtime, %{sleep_revision: make_ref(), status: status})}
      end
    end
  end

  defp pending_work?(s, name) do
    Map.get(s.waiting, name, []) != [] or
      Store.query(s.db, "SELECT 1 FROM messages WHERE target=? LIMIT 1", [name]) != []
  end

  defp relaying?(s, name), do: Enum.any?(s.relays, fn {_, {_, source, target}} -> name in [source, target] end)

  defp expire_sleep(s) do
    Enum.reduce(Map.keys(s.cfg["containers"]), s, &expire_sleep(&2, &1))
  end

  defp expire_sleep(s, name) do
    due = System.monotonic_time(:millisecond)
    storage = s.cfg["containers"][name]["storage"]
    case (s[:sleep] || %{})[storage] do
      deadline when is_integer(deadline) and deadline <= due ->
        if not relaying?(s, name) and not pending_work?(s, name), do: park(s, name), else: s
      _ -> s
    end
  end

  defp park(s, name) do
    storage = s.cfg["containers"][name]["storage"]
    cfg = put_in(s.cfg, ["containers", name, "generation"], Policy.token())
    Store.transaction(s.db, fn ->
      Store.query(s.db, "INSERT OR REPLACE INTO container_sleep VALUES(?,NULL)", [storage])
      Store.query(s.db, "UPDATE config SET document=? WHERE id=1", [Jason.encode!(cfg)])
    end)
    s |> close_invalid_streams(%{s | cfg: cfg}) |> sync_sleep()
  end

  defp wake(s, name) do
    storage = s.cfg["containers"][name]["storage"]
    if Map.has_key?(s[:sleep] || %{}, storage) do
      Store.query(s.db, "DELETE FROM container_sleep WHERE storage=?", [storage])
      sync_sleep(s)
    else
      s
    end
  end

  defp rpc(s, name, %{"op" => "cancel_sleep"} = request) when map_size(request) == 1 do
    {ok(), wake(s, name)}
  end

  defp rpc(s, name, %{"op" => "sleep"} = request) do
    immediate = Map.get(request, "now", false)
    storage = s.cfg["containers"][name]["storage"]
    cond do
      not is_boolean(immediate) or (Map.keys(request) -- ["op", "now"]) != [] -> {err("invalid_request"), s}
      pending_work?(s, name) -> {err("sleep_busy"), s}
      immediate and not relaying?(s, name) -> {ok(), park(s, name)}
      true ->
        deadline = System.monotonic_time(:millisecond) + if(immediate, do: 0, else: @sleep_grace_ms)
        Store.query(s.db, "INSERT INTO container_sleep VALUES(?,?) ON CONFLICT(storage) DO UPDATE SET deadline=min(deadline,excluded.deadline)", [storage, deadline])
        {ok(), sync_sleep(s)}
    end
  end

  defp rpc(s, name, %{"op" => "send", "to" => target, "body" => body} = request) do
    target = Policy.target(target)
    if Policy.allowed?(s.cfg, "messages", name, target) and Policy.active?(s.cfg, target) do
      {Store.transaction(s.db, fn -> enqueue(s, name, target, body, own_parent(s, name, request["parent"])) end), s}
    else
      {err("message_denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "receive"}) do
    result = Store.transaction(s.db, fn ->
      case Store.query(s.db, "SELECT id,sender,body,event_id,source_identity FROM messages WHERE target=? ORDER BY id LIMIT 1", [name]) do
        [] -> ok(nil)
        [[id, sender, body, event_id, identity]] ->
          Store.query(s.db, "DELETE FROM messages WHERE id=?", [id])
          received = Store.event(s.db, name, "message_received", nil, "done", event_id, sender)
          ok(%{"id" => id, "from" => Jason.decode!(identity), "body" => Jason.decode!(body), "event_id" => received})
      end
    end)
    {result, s}
  end

  defp rpc(s, "agent-manager", %{"op" => "activity_delegate", "from" => from, "to" => to, "parent" => id}) do
    with true <- Store.cursor?(id) and id > 0 and from != to,
         %{"type" => "agent", "storage" => owner} <- s.cfg["containers"][from],
         %{"type" => "agent", "storage" => recipient} <- s.cfg["containers"][to],
         [[^id]] <- Store.query(s.db,
           "SELECT id FROM events WHERE id=? AND actor=? AND actor_storage=? AND kind='activity' AND state='start'",
           [id, from, owner]) do
      Store.query(s.db, "INSERT OR IGNORE INTO activity_parents(storage,event_id) VALUES(?,?)", [recipient, id])
      {ok(true), s}
    else
      _ -> {err("activity_invalid_parent"), s}
    end
  end

  defp rpc(s, name, %{"op" => "activity", "title" => title, "state" => state} = request)
      when is_binary(title) and title != "" and state in ["start", "progress", "done", "error"] do
    container = Policy.container(s.cfg, name)
    storage = container["storage"]
    id = request["parent"]
    metadata = request["metadata"]
    cond do
      metadata != nil and not is_map(metadata) -> {err("activity_invalid_metadata"), s}
      id == nil or own_parent(s, name, id) != nil or
          (state == "start" and Store.cursor?(id) and
            Store.query(s.db, "SELECT event_id FROM activity_parents WHERE storage=? AND event_id=?", [storage, id]) == [[id]]) ->
        event = Store.event(s.db, name, "activity", title, state, id, nil, Policy.instance_title(container),
          metadata: metadata, actor_storage: storage)
        {ok(event), s}
      true -> {err("activity_invalid_parent"), s}
    end
  end

  defp rpc(s, name, %{"op" => "events_read"} = request) do
    if Policy.privileged?(s.cfg, name, "events:read") do
      {history_page(request, fn before, limit -> Store.events(s.db, before, limit) end), s}
    else
      {err("events_denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "events_stream"} = request) do
    if Policy.privileged?(s.cfg, name, "events:stream") do
      reply = with true <- Store.cursor?(request["after"]),
                   {:ok, limit} <- Store.page_limit(request["limit"]) do
        ok(Store.events_after(s.db, request["after"], limit))
      else
        false -> err("invalid_cursor")
        {:error, reason} -> err(reason)
      end
      {reply, s}
    else
      {err("events_denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "shared_list"}) do
    if Policy.container(s.cfg, name)["manifest"]["shared"] do
      {ok(Enum.map(Store.query(s.db, "SELECT name FROM shared_files ORDER BY name"), &hd/1)), s}
    else
      {err("shared_denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "shared_get", "name" => file}) do
    if Policy.container(s.cfg, name)["manifest"]["shared"] and Policy.filename?(file) do
      result = case Store.query(s.db, "SELECT contents FROM shared_files WHERE name=?", [file]) do
        [[contents]] -> ok(contents)
        [] -> err("file_not_found")
      end
      {result, s}
    else
      {err("shared_denied_or_invalid_name"), s}
    end
  end

  defp rpc(s, name, %{"op" => "shared_put", "name" => file, "contents" => contents})
      when is_binary(contents) do
    if Policy.container(s.cfg, name)["manifest"]["shared"] and Policy.filename?(file) do
      Store.query(s.db, "INSERT INTO shared_files VALUES(?,?) ON CONFLICT(name) DO UPDATE SET contents=excluded.contents", [file, contents])
      {ok(), s}
    else
      {err("shared_denied_or_invalid_name"), s}
    end
  end

  defp rpc(s, name, %{"op" => "instantiate", "type" => _, "instance" => _} = request) do
    instance_change(s, name, request |> Map.delete("op") |> Map.put("action", "instantiate"))
  end
  defp rpc(s, name, %{"op" => "destroy_instance", "name" => target} = request) when map_size(request) == 2 do
    instance_change(s, name, %{"action" => "destroy_instance", "name" => Policy.target(target)})
  end

  defp rpc(s, name, %{"op" => "propose"} = request) do
    changes = request["changes"]
    title = request["title"] || "構成変更"
    thread = request["thread"]
    with true <- is_binary(title) and String.trim(title) != "",
         true <- request["expected_epoch"] == nil or request["expected_epoch"] == s.epoch,
         true <- request["message"] == nil or is_binary(request["message"]),
         true <- thread == nil or (can_participate?(s,name,thread,"discussion:amend") and pending?(s,thread)),
         true <- is_list(changes) and Enum.all?(changes, &(is_map(&1) and not Map.has_key?(&1,"implicit_cleanup"))),
         true <- authorized_changes?(s, name, changes, "propose:"),
         {:ok, cfg} <- Policy.apply_changes(s.cfg, changes),
         ops = Snapshot.operations(changes),
         reservations = Snapshot.reservation(s.cfg,cfg),
         bindings = Snapshot.bindings(s.cfg,ops),
         files = Snapshot.files(cfg),
         {:ok, preview} <- Snapshot.transition(s.cfg,files,ops,reservations,bindings),
         semantic = Snapshot.changes(s.cfg,preview,ops),
         true <- authorized_changes?(s,name,semantic,"propose:") do
      save_candidate(s,name,thread,title,files,[s.head],ops,reservations,bindings,request["parent"],nil,request["message"])
    else
      {:error, reason} -> {err(reason), s}
      _ -> {err("proposal_denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "apply_changes", "changes" => changes} = request) do
    title = request["title"] || "管理者による構成変更"
    with true <- name == "root" and is_binary(title) and String.trim(title) != "",
         true <- request["expected_epoch"] == s.epoch,
         true <- is_list(changes) and Enum.all?(changes, &(is_map(&1) and not Map.has_key?(&1,"implicit_cleanup"))),
         true <- authorized_changes?(s, name, changes, "approve:"),
         {:ok, cfg} <- Policy.apply_changes(s.cfg, changes),
         true <- ConfigGit.valid_files?(Snapshot.files(cfg)) do
      apply_configuration(s, name, cfg, changes, title, nil)
    else
      {:error, reason} -> {err(reason), s}
      _ -> {err("direct_change_denied_or_stale"), s}
    end
  end

  defp rpc(s, name, %{"op" => "proposal_review", "id" => id} = request) when is_binary(id) do
    if can_participate?(s,name,id,"discussion:read") do
      {ok(proposal(s,id,request["commit"])), s}
    else
      {err("denied"),s}
    end
  end

  defp rpc(s,name,%{"op"=>"thread_comment","id"=>id,"body"=>body}=request)
       when is_binary(id) and is_binary(body) and byte_size(body)>0 do
    commit = request["commit"]
    if can_participate?(s,name,id,"discussion:comment") and (commit == nil or proposal(s,id,commit) != nil) do
      comment(s,id,commit,name,body)
      {ok(),s}
    else
      {err("denied"),s}
    end
  end

  defp rpc(s,name,%{"op"=>"pending_threads"}) do
    if Policy.privileged?(s.cfg,name,"proposal:merge") or Policy.privileged?(s.cfg,name,"discussion:read") do
      rows = Store.query(s.db,"SELECT p.id,p.title,p.latest,v.base_hash FROM proposals p JOIN proposal_versions v ON p.id=v.thread AND p.latest=v.commit_hash WHERE p.status='pending'")
      {ok(Enum.map(rows,fn [id,title,commit,base] -> %{"id"=>id,"title"=>title,"commit"=>commit,"base"=>base,"stale"=>base != s.head} end)),s}
    else
      {err("denied"),s}
    end
  end

  defp rpc(s,name,%{"op"=>"merge_proposal","id"=>id}=request) do
    p = proposal(s,id,request["commit"])
    if is_map(request["resolutions"] || %{}) && p && p["status"]=="pending" && (Policy.privileged?(s.cfg,name,"proposal:merge") or can_participate?(s,name,id,"discussion:amend")) do
      merge_candidate(s,name,p,request["resolutions"] || %{})
    else
      {err("denied"),s}
    end
  end

  defp rpc(s,name,%{"op"=>"remotes"}) do
    if name=="root" or Policy.privileged?(s.cfg,name,"remote:read") do
      {ok(Enum.map(Store.query(s.db,"SELECT name,url,ref,registration,commit_hash FROM remotes ORDER BY name"),fn [n,url,ref,registration,commit] ->
        %{"name"=>n,"url"=>url,"ref"=>ref,"registration"=>registration,"commit"=>commit}
      end)),s}
    else
      {err("denied"),s}
    end
  end
  defp rpc(s,name,%{"op"=>"remote_register","name"=>n,"url"=>url,"ref"=>ref}) do
    if name=="root" and Policy.name?(n) and valid_remote?(url,ref) do
      Store.query(s.db,"INSERT INTO remotes VALUES(?,?,?,?,NULL) ON CONFLICT(name) DO UPDATE SET url=excluded.url,ref=excluded.ref,registration=excluded.registration,commit_hash=NULL",[n,url,ref,Policy.token()])
      Store.audit(s.db,name,"remote_registered",%{"name"=>n,"url"=>url,"ref"=>ref})
      {ok(),s}
    else
      {err("invalid_remote_or_denied"),s}
    end
  end
  defp rpc(s,name,%{"op"=>"remote_remove","name"=>n}) when is_binary(n) do
    if name=="root" do
      Store.query(s.db,"DELETE FROM remotes WHERE name=?",[n])
      Store.audit(s.db,name,"remote_removed",%{"name"=>n})
      {ok(),s}
    else
      {err("denied"),s}
    end
  end
  defp rpc(s,name,%{"op"=>"remote_files","name"=>n}=request) when is_binary(n) do
    with true <- name=="root" or Policy.privileged?(s.cfg,name,"remote:read"),
         [[id]] when is_binary(id) <- Store.query(s.db,"SELECT commit_hash FROM remotes WHERE name=?",[n]) do
      files = ConfigGit.read(s.repo,id)
      case request["path"] do
        nil -> {ok(Enum.sort(Map.keys(files))),s}
        path when is_binary(path) -> {ok(files[path]),s}
        _ -> {err("invalid_path"),s}
      end
    else
      _ -> {err("remote_read_denied"),s}
    end
  end
  defp rpc(s, name, %{"op" => "remote_merge_prepare", "name" => n, "remote_commit" => id})
       when is_binary(n) and is_binary(id) do
    with true <- name == "root" or
           (Policy.privileged?(s.cfg, name, "remote:read") and Policy.privileged?(s.cfg, name, "inspect:design")),
         true <- ConfigGit.oid?(id),
         [[1]] <- Store.query(s.db, """
           SELECT 1 FROM remotes r WHERE r.name=? AND (r.commit_hash=? OR EXISTS (
             SELECT 1 FROM remote_fetches f WHERE f.registration=r.registration AND f.commit_hash=?))
           """, [n,id,id]) do
      bundle = ConfigGit.merge_bundle(s.repo, s.head, id)
      :ok = Store.record_remote_merge(s.db, n, s.head, id, Jason.encode!(s.cfg))
      {ok(%{"approved_head" => s.head, "remote_commit" => id, "bundle" => Base.encode64(bundle)}), s}
    else
      false -> {err("remote_merge_denied"), s}
      [] -> {err("remote_commit_unavailable"), s}
    end
  end

  defp rpc(s, name, %{"op" => "remote_propose", "name" => n} = request) when is_binary(n) do
    with true <- name == "root" or Policy.privileged?(s.cfg, name, "remote:propose"),
         {:ok, plan} <- remote_merge_plan(s, n, request),
         {:ok, files} <- merge_remote_files(s, plan),
         {:ok, preview, reservations} <- remote_preview(plan.cfg, files),
         changes = Snapshot.changes(plan.cfg, preview, []),
         true <- authorized_changes?(s, name, changes, "propose:") or changes == [] do
      save_candidate(s, name, nil, "Remote: " <> n, files, [plan.approved_head, plan.remote_commit], [], reservations, %{}, request["parent"])
    else
      {:error, reason} -> {err(reason), s}
      _ -> {err("remote_proposal_denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "design_context"}) do
    if Policy.privileged?(s.cfg, name, "inspect:design") do
      defs = Map.new(Policy.containers(s.cfg), fn {n, d} ->
        {n, Map.put(Map.merge(Map.take(d["manifest"], ~w(kind runtime network shared workspace workspace_allocatable title endpoint protocol instantiable scopes)), Map.take(d, ~w(running type instance subtype generation allow_privileges deny_privileges workspace_allocation title))), "effective_security_models", security_models(s.cfg, d["type"], d["subtype"]))}
      end)
      proposals = Store.query(s.db, "SELECT id,status,title FROM proposals WHERE actor=? AND actor_storage=? ORDER BY created DESC", [name, s.cfg["containers"][name]["storage"]])
      {ok(%{"epoch" => s.epoch, "head" => s.head, "runtimes" => Map.keys(s.cfg["runtime_bindings"] || %{}), "hooks" => s.cfg["hooks"], "containers" => defs, "types" => type_status(s), "subtypes" => subtype_status(s.cfg), "instance_access" => s.cfg["instance_access"],
        "instance_messages" => s.cfg["instance_messages"], "retired" => s.cfg["retired"], "runtime" => s.runtime.status,
        "admin_update" => Map.take(Map.get(s, :admin_update) || %{}, ~w(phase failure)),
        "privileges" => s.cfg["privileges"], "access" => access_metadata(s.cfg), "messages" => s.cfg["messages"],
        "effective_privileges" => Enum.filter(Policy.privileges(), &Policy.privileged?(s.cfg, name, &1)),
        "available_services" => Enum.filter(Map.keys(defs), &(Policy.allowed?(s.cfg, "access", name, &1) and Policy.active?(s.cfg, &1))),
        "scheduler" => s.cfg["scheduler"], "proposals" => Enum.map(proposals, fn [id, status, title] ->
          %{"id" => id, "status" => status, "title" => title}
        end)}), s}
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "design_definition", "name" => target}) when is_binary(target) do
    definition = inspected_definition(s.cfg, target)
    if Policy.privileged?(s.cfg, name, "inspect:design") and definition != nil do
      {ok(definition), s}
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "status"}) do
    if root_privilege?(s, name, "inspect") do
      defs = Map.new(Policy.containers(s.cfg), fn {n, d} ->
        {n, Map.put(Map.merge(Map.take(d["manifest"], ~w(kind runtime network shared workspace workspace_allocatable title endpoint instantiable scopes)), Map.drop(d, ["manifest"])), "effective_security_models", security_models(s.cfg, d["type"], d["subtype"]))}
      end)
      defs = Map.new(defs, fn {name, d} ->
        {name, Map.put(d, "sleeping", Map.has_key?(s[:sleep] || %{}, d["storage"]))}
      end)
      {ok(%{"epoch" => s.epoch, "head" => s.head, "runtimes" => Map.keys(s.cfg["runtime_bindings"] || %{}), "hooks" => s.cfg["hooks"], "containers" => defs, "types" => type_status(s), "subtypes" => subtype_status(s.cfg), "instance_access" => s.cfg["instance_access"],
        "instance_messages" => s.cfg["instance_messages"], "retired" => s.cfg["retired"], "runtime" => s.runtime.status,
        "admin_update" => Map.take(Map.get(s, :admin_update) || %{}, ~w(phase failure)),
        "privileges" => s.cfg["privileges"], "access" => access_metadata(s.cfg), "messages" => s.cfg["messages"],
        "scheduler" => s.cfg["scheduler"]}), s}
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "definition", "name" => target}) do
    if root_privilege?(s, name, "inspect"), do: {ok(inspected_definition(s.cfg, target)), s}, else: {err("denied"), s}
  end

  defp rpc(s, name, %{"op" => "task_history", "name" => target}) when is_binary(target) do
    if root_privilege?(s, name, "inspect") and Policy.task_snapshot(s.cfg, target) != nil do
      rows = Store.query(s.db, "SELECT epoch,at,commit_hash FROM task_revisions WHERE name=? ORDER BY epoch DESC", [target])
      {ok(%{"epoch" => s.epoch, "revisions" => Enum.map(rows, fn [epoch, at, hash] -> %{"epoch" => epoch, "at" => at, "commit"=>hash} end)}), s}
    else
      {err("denied_or_not_task"), s}
    end
  end

  defp rpc(s, name, %{"op" => "task_revision", "name" => target, "revision" => revision})
      when is_binary(target) and is_integer(revision) and revision >= 0 and revision <= 9_223_372_036_854_775_807 do
    if root_privilege?(s, name, "inspect") and Policy.task_snapshot(s.cfg, target) != nil do
      case Store.task_revision(s.db, s.repo, target, revision) do
        nil -> {err("revision_not_found"), s}
        item -> {ok(Map.merge(item, %{"current_epoch" => s.epoch, "current" => Policy.task_snapshot(s.cfg, target)})), s}
      end
    else
      {err("denied_or_not_task"), s}
    end
  end

  defp rpc(s, name, %{"op" => "rollback_task", "name" => target, "revision" => revision, "expected_epoch" => expected})
      when is_binary(target) and is_integer(revision) and revision >= 0 and revision <= 9_223_372_036_854_775_807 and is_integer(expected) do
    authorized = root_privilege?(s, name, "inspect") and
      Enum.all?(~w(define state privilege access message_access), &root_privilege?(s, name, "approve:" <> &1))
    if authorized do
      if expected == s.epoch do
        case Store.task_revision(s.db, s.repo, target, revision) do
          nil -> {err("revision_not_found"), s}
          %{"snapshot" => snapshot} ->
            case Policy.restore_task(s.cfg, target, snapshot) do
              {:ok, cfg} -> rollback_task(s, name, target, revision, cfg)
              {:error, reason} -> {err(reason), s}
            end
        end
      else
        {err("stale_rollback_preview"), s}
      end
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "proposals"}) do
    if root_privilege?(s, name, "inspect") do
      rows = Store.query(s.db, "SELECT id,actor,status,created,decided,title,latest FROM proposals ORDER BY created DESC")
      {ok(Enum.map(rows, fn [id, actor, status, created, decided, title, commit] ->
        %{"title" => title, "id" => id, "actor" => actor, "status" => status, "created" => created, "decided" => decided, "commit"=>commit}
      end)), s}
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "proposal", "id" => id}=request) when is_binary(id) do
    if root_privilege?(s, name, "inspect"), do: {ok(proposal(s, id, request["commit"], true)), s}, else: {err("denied"), s}
  end

  defp rpc(s, name, %{"op" => "audit"} = request) do
    if root_privilege?(s, name, "inspect") do
      {history_page(request, fn before, limit -> Store.audit_page(s.db, before, limit) end), s}
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "record_review", "id" => id, "commit"=>commit, "review" => review} = request)
      when is_binary(id) and is_binary(commit) and is_binary(review) and byte_size(review) > 0 do
    p = proposal(s, id, commit)
    if root_privilege?(s, name, "review") and p != nil and p["status"] == "pending" and p["base"] == s.head and request["epoch"] == s.epoch do
      Store.transaction(s.db, fn ->
        Store.query(s.db,"INSERT INTO proposal_reviews(thread,commit_hash,epoch,actor,at,review) VALUES(?,?,?,?,?,?)",[id,commit,s.epoch,name,now(),review])
        Store.audit(s.db, name, "review_recorded", %{"id" => id,"commit"=>commit})
      end)
      {ok(), s}
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "decide", "id" => id, "commit"=>commit, "approve" => approve} = request)
      when is_binary(id) and is_binary(commit) and is_boolean(approve) do
    p = proposal(s, id, commit)
    if p && p["status"] == "pending" && name == "root" && Policy.privileged?(s.cfg,name,"inspect") &&
      (not approve or (request["expected_epoch"] == s.epoch and p["base"] == s.head and
        (not p["review_required"] or (p["review_epoch"]==s.epoch and matching_review?(p, request))))) do
      decide(s, name, p, approve)
    else
      {err("decision_denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "schedule_decision", "nonce" => nonce, "delivery" => delivery} = request) when is_binary(nonce) do
    settings = s.cfg["scheduler"]
    case Store.query(s.db, "SELECT nonce,epoch FROM schedule WHERE id=1") do
      [[^nonce, epoch]] when epoch == s.epoch ->
        if settings && settings["decider"] == name do
          result = Store.transaction(s.db, fn ->
            result = case delivery do
              nil -> ok()
              %{"to" => target, "body" => body} ->
                if target in settings["targets"] and Policy.active?(s.cfg, target),
                  do: enqueue(s, "$scheduler", target, body, own_parent(s, name, request["parent"])), else: err("scheduler_target_denied")
              _ -> err("invalid_delivery")
            end
            Store.query(s.db, "UPDATE schedule SET nonce=NULL,epoch=NULL WHERE id=1")
            result
          end)
          {result, s}
        else
          {err("denied"), s}
        end
      _ -> {err("invalid_nonce"), s}
    end
  end

  defp rpc(s, _, _), do: {err("unknown_operation"), s}

  defp instance_change(s, name, change) do
    with true <- Policy.privileged?(s.cfg, name, change["action"]),
         {:ok, cfg} <- Policy.apply_change(s.cfg, change) do
      {reply, next} = apply_configuration(s, name, cfg, [change], instance_change_title(change), nil)
      reply = if reply["ok"] && change["action"] == "instantiate", do: put_in(reply, ["ok", "identity"], Policy.identity(cfg, Policy.address(change["type"], change["instance"]))), else: reply
      {reply, next}
    else
      {:error, reason} -> {err(reason), s}
      _ -> {err("instance_management_denied"), s}
    end
  end

  defp instance_change_title(%{"action" => "instantiate", "type" => type, "instance" => instance} = change),
    do: "インスタンスを生成: " <> (change["title"] || Policy.address(type, instance))
  defp instance_change_title(%{"action" => "destroy_instance", "name" => name}), do: "インスタンスを削除: " <> name

  defp security_models(cfg, type, subtype) do
    parent = %{"type" => type, "subtype" => nil, "security" => cfg["types"][type]["manifest"]["security"]}
    if subtype == nil, do: [parent], else: [parent, %{"type" => type, "subtype" => subtype, "security" => cfg["subtypes"][type][subtype]["security"]}]
  end

  defp inspected_definition(cfg, target) do
    case Policy.container(cfg, target) || cfg["types"][target] do
      nil -> nil
      d -> Map.put(d, "effective_security_models", security_models(cfg, d["type"] || target, d["subtype"]))
    end
  end

  defp subtype_status(cfg) do
    Map.new(cfg["subtypes"] || %{}, fn {type, definitions} ->
      {type, Map.new(definitions, fn {name, d} ->
        {name, Map.put(d, "effective_security_models", security_models(cfg, type, name))}
      end)}
    end)
  end

  defp type_status(s) do
    Map.new(s.cfg["types"], fn {type, d} ->
      result = Map.get(Map.get(s, :build_results, %{}), d["revision"])
      state = cond do
        d["manifest"]["build"] == nil -> if(s.cfg["runtime_bindings"][d["manifest"]["runtime"]], do: "ready", else: "runtime_not_available")
        result && result["image"] -> "ready"
        result -> "build_failed"
        true -> "building"
      end
      {type, Map.merge(Map.take(d["manifest"], ~w(kind runtime network shared workspace workspace_allocatable title endpoint instantiable protocol scopes)),
        %{"effective_security_models" => security_models(s.cfg, type, nil), "revision" => d["revision"], "build_status" => state, "build_result" => result,
          "resolved_image" => s.cfg["runtime_bindings"][d["manifest"]["runtime"]], "has_build" => d["manifest"]["build"] != nil})}
    end)
  end

  defp history_page(request, read) do
    before = request["before"]
    with true <- before == nil or Store.cursor?(before),
         {:ok, limit} <- Store.page_limit(request["limit"]) do
      ok(read.(before, limit))
    else
      false -> err("invalid_cursor")
      {:error, reason} -> err(reason)
    end
  end

  defp matching_review?(p, request), do: is_binary(p["review"]) and digest(p["review"]) == request["review_digest"]

  defp digest(text), do: Base.encode16(:crypto.hash(:sha256, text), case: :lower)

  defp root_privilege?(s, name, privilege), do: name == "root" and Policy.privileged?(s.cfg, name, privilege)

  defp authorized_changes?(s, name, changes, prefix) when is_list(changes) and changes != [] do
    Enum.all?(changes, fn
      %{"action" => action,"implicit_cleanup"=>true} when action in ~w(instance_privilege instance_access instance_message_access) ->
        Policy.privileged?(s.cfg,name,prefix <> "destroy_instance")
      %{"action" => action} -> action in Policy.actions() and Policy.privileged?(s.cfg, name, prefix <> action)
      _ -> false
    end)
  end
  defp authorized_changes?(_, _, _, _), do: false

  defp pending?(s,id), do: Store.query(s.db,"SELECT status FROM proposals WHERE id=?",[id]) == [["pending"]]
  defp can_participate?(s,name,id,privilege) when is_binary(id) do
    case Store.query(s.db,"SELECT actor,actor_storage FROM proposals WHERE id=?",[id]) do
      [[actor,storage]] -> name=="root" or Policy.privileged?(s.cfg,name,privilege) or
        (actor==name and s.cfg["containers"][name]["storage"]==storage)
      _ -> false
    end
  end
  defp can_participate?(_,_,_,_), do: false

  defp comment(s,id,commit,actor,body) do
    Store.query(s.db,"INSERT INTO proposal_comments(thread,commit_hash,actor,at,body) VALUES(?,?,?,?,?)",[id,commit,actor,now(),body])
  end

  defp proposal(s,id,requested,presentation \\ false) do
    with [[actor,storage,title,status,created,decided,latest,selected]] <- Store.query(s.db,"SELECT actor,actor_storage,title,status,created,decided,latest,selected FROM proposals WHERE id=?",[id]),
         commit = requested || selected || latest,
         [[base,author,author_storage,epoch,ops,reservations,bindings]] <- Store.query(s.db,"SELECT base_hash,actor,actor_storage,epoch,operations,reservations,bindings FROM proposal_versions WHERE thread=? AND commit_hash=?",[id,commit]) do
      ops = Jason.decode!(ops)
      base_files = if base==s.head, do: Snapshot.files(s.cfg), else: ConfigGit.read(s.repo,base)
      changes = Snapshot.diff(base_files,ConfigGit.read(s.repo,commit),ops)
      versions = for [hash,b,a,at] <- Store.query(s.db,"SELECT commit_hash,base_hash,actor,created FROM proposal_versions WHERE thread=? ORDER BY rowid",[id]),
        do: %{"commit"=>hash,"base"=>b,"actor"=>a,"created"=>at}
      comments = for [hash,a,at,body] <- Store.query(s.db,"SELECT commit_hash,actor,at,body FROM proposal_comments WHERE thread=? ORDER BY id",[id]),
        do: %{"commit"=>hash,"actor"=>a,"at"=>at,"body"=>body}
      reviews = for [a,at,e,r] <- Store.query(s.db,"SELECT actor,at,epoch,review FROM proposal_reviews WHERE thread=? AND commit_hash=? ORDER BY id",[id,commit]),
        do: %{"actor"=>a,"at"=>at,"epoch"=>e,"review"=>r}
      last = List.last(reviews) || %{}
      details = %{"id"=>id,"actor"=>author,"actor_storage"=>author_storage,"thread_actor"=>actor,"thread_storage"=>storage,"title"=>title,
        "status"=>status,"created"=>created,"decided"=>decided,"commit"=>commit,"latest"=>latest,"selected"=>selected,"base"=>base,
        "head"=>s.head,"stale"=>base != s.head,"epoch"=>s.epoch,"created_epoch"=>epoch,"changes"=>changes,
        "operations"=>ops,"reservations"=>Jason.decode!(reservations),"bindings"=>Jason.decode!(bindings),
        "review_required"=>Policy.review_required?(changes) or changes==[],"review"=>last["review"],"review_epoch"=>last["epoch"],
        "versions"=>versions,"comments"=>comments,"reviews"=>reviews}
      if presentation do
        thread_reviews = for [hash,a,at,e,r] <- Store.query(s.db,"SELECT commit_hash,actor,at,epoch,review FROM proposal_reviews WHERE thread=? ORDER BY id",[id]),
          do: %{"commit"=>hash,"actor"=>a,"at"=>at,"epoch"=>e,"review"=>r}
        names = for %{"action"=>"define","manifest"=>%{"name"=>n}} <- changes, do: n
        Map.merge(details, %{"thread_reviews"=>thread_reviews,"before_definitions"=>Snapshot.definitions(base_files,names)})
      else
        details
      end
    else
      _ -> nil
    end
  end

  defp save_candidate(s,name,thread,title,files,[base | _] = parents,ops,reservations,bindings,parent,author \\ nil,message \\ nil) do
    author = author || name
    id = thread || Policy.token()
    commit = ConfigGit.commit(s.repo,files,parents,title <> "
" <> Snapshot.json(%{"operations"=>ops,"reservations"=>reservations,"bindings"=>bindings}))
    Store.transaction(s.db,fn ->
      unless thread do
        Store.query(s.db,"INSERT INTO proposals(id,actor,actor_storage,title,status,created,latest) VALUES(?,?,?,?,'pending',?,?)",
          [id,name,s.cfg["containers"][name]["storage"],title,now(),commit])
      end
      Store.query(s.db,"INSERT INTO proposal_versions VALUES(?,?,?,?,?,?,?,?,?,?)",[id,commit,base,author,s.cfg["containers"][author]["storage"],now(),s.epoch,
        Jason.encode!(ops),Jason.encode!(reservations),Jason.encode!(bindings)])
      Store.query(s.db,"UPDATE proposals SET latest=? WHERE id=?",[commit,id])
      if author != name, do: comment(s,id,commit,name,"統合候補を追加")
      if is_binary(message) and String.trim(message) != "", do: comment(s,id,commit,name,message)
      Store.audit(s.db,name,"proposed",%{"id"=>id,"commit"=>commit,"title"=>title})
      Store.event(s.db,name,"change_proposed",title,"done",own_parent(s,name,parent),id,Policy.instance_title(Policy.container(s.cfg,name)))
    end)
    {ok(id),s}
  end

  defp merge_candidate(s,name,p,resolutions) do
    if p["base"]==s.head do
      {ok(p["id"]),s}
    else
      with true <- s.cfg["containers"][p["actor"]]["storage"] == p["actor_storage"],
           {:ok, files} <- Snapshot.merge(ConfigGit.read(s.repo,p["base"]),Snapshot.files(s.cfg),ConfigGit.read(s.repo,p["commit"]),resolutions),
           {:ok, preview} <- Snapshot.transition(s.cfg,files,p["operations"],p["reservations"],p["bindings"]),
           changes = Snapshot.changes(s.cfg,preview,p["operations"]),
           true <- authorized_changes?(s,p["actor"],changes,"propose:") or changes==[] do
        save_candidate(s,name,p["id"],p["title"],files,[s.head,p["commit"]],p["operations"],p["reservations"],p["bindings"],nil,p["actor"])
      else
        {:error,reason} ->
          comment(s,p["id"],p["commit"],name,Jason.encode!(%{"merge_conflict"=>reason,"head"=>s.head}))
          {err(reason),s}
        _ -> {err("merge_denied"),s}
      end
    end
  end

  defp valid_remote?(url,ref) when is_binary(url) and is_binary(ref) do
    uri = URI.parse(url)
    uri.scheme=="https" and is_binary(uri.host) and uri.userinfo==nil and uri.fragment==nil and uri.query==nil and
      uri.port==443 and Regex.match?(~r/\Arefs\/heads\/[A-Za-z0-9][A-Za-z0-9._\/-]*\z/,ref) and not String.contains?(ref,["..","//","@{"])
  end
  defp valid_remote?(_, _), do: false

  defp remote_preview(cfg,files) do
    # New registrations are assigned locally, not imported from the publisher.
    with {:ok, next} <- Snapshot.transition(cfg,files,[],%{},%{}) do
      {:ok,next,Snapshot.reservation(cfg,next)}
    end
  end

  defp remote_merge_snapshots(repo, approved_head, remote_commit, cfg) do
    base = ConfigGit.merge_base(repo, approved_head, remote_commit)

    with {:ok, incoming} <- Snapshot.normalize(ConfigGit.read(repo, remote_commit)),
         {:ok, ancestor} <- Snapshot.normalize(ConfigGit.read(repo, base)) do
      {:ok, ancestor, Snapshot.files(cfg), incoming}
    end
  end

  defp remote_merge_plan(s, n, request) do
    case Map.drop(request, ~w(op name parent)) do
      %{"approved_head" => approved, "remote_commit" => remote, "merge_commit" => merge, "merge_bundle" => bundle} = fields
      when map_size(fields) == 4 and is_binary(approved) and is_binary(remote) and is_binary(merge) and is_binary(bundle) ->
        case Store.remote_merge_document(s.db, n, approved, remote) do
          nil ->
            {:error, "remote_merge_not_prepared"}

          document ->
            cfg = if approved == s.head, do: s.cfg, else: Policy.normalize_access(Jason.decode!(document))
            {:ok, %{approved_head: approved, remote_commit: remote, cfg: cfg, strategy: {:merge, merge, bundle}}}
        end

      fields when map_size(fields) == 0 ->
        current_remote_plan(s, n, %{})

      %{"resolutions" => value} = fields when map_size(fields) == 1 ->
        resolutions = value || %{}
        if is_map(resolutions), do: current_remote_plan(s, n, resolutions), else: {:error, "remote_proposal_denied"}

      _ ->
        {:error, "invalid_merge_bundle"}
    end
  end

  defp current_remote_plan(s, n, resolutions) do
    case Store.query(s.db, "SELECT commit_hash FROM remotes WHERE name=?", [n]) do
      [[id]] when is_binary(id) ->
        {:ok, %{approved_head: s.head, remote_commit: id, cfg: s.cfg, strategy: {:sides, resolutions}}}

      _ ->
        {:error, "remote_proposal_denied"}
    end
  end

  defp merge_remote_files(s, %{approved_head: approved, remote_commit: remote, cfg: cfg, strategy: {:sides, resolutions}}) do
    with {:ok, base, local, incoming} <- remote_merge_snapshots(s.repo, approved, remote, cfg) do
      Snapshot.merge(base, local, incoming, resolutions)
    end
  end

  defp merge_remote_files(s, %{approved_head: approved, remote_commit: remote, strategy: {:merge, merge, bundle}}) do
    with true <- ConfigGit.oid?(merge),
         {:ok, binary} <- Base.decode64(bundle),
         {:ok, files} <- ConfigGit.merge_files(s.repo, binary, approved, remote, merge),
         {:ok, normalized} <- Snapshot.normalize(files) do
      {:ok, normalized}
    else
      false -> {:error, "invalid_merge_bundle"}
      :error -> {:error, "invalid_merge_bundle"}
      {:error, reason} -> {:error, reason}
    end
  end

  defp decide(s, name, p, false) do
    Store.transaction(s.db, fn ->
      Store.query(s.db, "UPDATE proposals SET status='rejected',decided=?,selected=? WHERE id=?", [now(),p["commit"],p["id"]])
      Store.audit(s.db, name, "rejected", %{"id" => p["id"],"commit"=>p["commit"]})
      Store.event(s.db, name, "change_rejected", p["title"], "done", nil, p["id"])
    end)
    {ok(), s}
  end

  defp decide(s, name, p, true) do
    with true <- s.cfg["containers"][p["actor"]]["storage"] == p["actor_storage"],
         {:ok,cfg} <- Snapshot.transition(s.cfg,ConfigGit.read(s.repo,p["commit"]),p["operations"],p["reservations"],p["bindings"]),
         changes = Snapshot.changes(s.cfg,cfg,p["operations"]),
         true <- (authorized_changes?(s,p["actor"],changes,"propose:") and authorized_changes?(s,name,changes,"approve:")) or changes==[],
         true <- changes == p["changes"] do
      apply_configuration(s,name,cfg,changes,p["title"],p["id"],p["commit"])
    else
      _ -> {err("approval_requires_current_review_authorization"), s}
    end
  end

  defp apply_configuration(s, actor, cfg, changes, title, proposal_id, candidate \\ nil)

  defp apply_configuration(%{admin_update: update} = s, _, _, _, _, _, _) when not is_nil(update),
    do: {err("configuration_update_in_progress"), s}

  defp apply_configuration(s, actor, cfg, changes, title, proposal_id, candidate) do
    cfg = renew_proxy_generations(s.cfg, cfg)
    update = if admin_replaced?(s.cfg, cfg) do
      %{"phase" => "applying", "deadline" => now() + @admin_update_timeout,
        "before" => s.cfg, "before_head" => s.head, "proposal" => proposal_id}
    end

    epoch = s.epoch + 1
    files = Snapshot.files(cfg)
    # A merge commit with no tree changes still records the accepted distribution ancestor.
    merge = candidate != nil and length(ConfigGit.parents(s.repo,candidate)) > 1
    head = cond do
      files == Snapshot.files(s.cfg) and not merge -> s.head
      candidate -> candidate
      true -> ConfigGit.commit(s.repo,files,[s.head],title)
    end
    Store.transaction(s.db, fn ->
      Store.query(s.db, "UPDATE config SET epoch=?,document=? WHERE id=1", [epoch, Jason.encode!(cfg)])
      Store.query(s.db,"UPDATE config_head SET commit_hash=? WHERE id=1",[head])
      Store.record_task_revisions(s.db, epoch, cfg, s.repo, head, s.cfg)
      if proposal_id do
        Store.query(s.db, "UPDATE proposals SET status='approved',decided=?,selected=? WHERE id=?", [now(),candidate,proposal_id])
      end
      Store.query(s.db, "UPDATE schedule SET nonce=NULL,epoch=NULL WHERE id=1")
      Store.query(s.db, "DELETE FROM messages WHERE sender='$scheduler'")
      prune_messages(s, cfg)
      prune_sleep(s, cfg)
      if update, do: save_admin_update(s.db, update), else: notify_configuration_hooks(s, cfg, head)
      Store.audit(s.db, actor, if(proposal_id, do: "approved", else: "applied_directly"),
        %{"id" => proposal_id, "epoch" => epoch, "head"=>head,"title" => title, "changes" => Enum.map(changes, & &1["action"])})
      Store.event(s.db, actor, if(proposal_id, do: "change_approved", else: "change_applied"), title, "done", nil, proposal_id, Policy.instance_title(Policy.container(s.cfg, actor)))
    end)
    if head != s.head, do: ConfigGit.publish(s.repo,head)
    next = s |> Map.put(:head, head) |> Map.put(:admin_update, update)
    {ok(%{"epoch" => epoch, "head"=>head,"runtime" => "reconciling"}), configuration_committed(next, cfg, epoch)}
  end

  defp rollback_task(s, actor, target, revision, cfg) do
    {reply,next} = apply_configuration(s,actor,cfg,Snapshot.changes(s.cfg,cfg,[]),"Rollback #{target} to #{revision}",nil)
    if reply["ok"] do
      Store.audit(s.db,actor,"task_rolled_back",%{"name"=>target,"revision"=>revision,"epoch"=>next.epoch})
      Store.event(s.db,actor,"task_rolled_back",nil,"done",nil,target)
    end
    {reply,next}
  end

  defp admin_replaced?(before, cfg) do
    before["types"]["root"]["manifest"]["endpoint"] == "admin" and
      before["types"]["auth"]["manifest"]["endpoint"] == "auth" and
      (Enum.any?(~w(root auth), &(Policy.identity(before, &1) != Policy.identity(cfg, &1))) or
        Policy.connection_scopes(before, "root", "auth") != Policy.connection_scopes(cfg, "root", "auth"))
  end

  defp renew_proxy_generations(before, cfg) do
    update_in(cfg["containers"], fn containers ->
      Map.new(containers, fn {name, d} ->
        changed = d["generation"] == before["containers"][name]["generation"] and
          Runtime.proxy_enabled?(before, name) != Runtime.proxy_enabled?(cfg, name)
        {name, if(changed, do: Map.put(d, "generation", Policy.token()), else: d)}
      end)
    end)
  end

  defp save_admin_update(db, update), do:
    Store.query(db, "INSERT OR REPLACE INTO admin_update VALUES(1,?)", [Jason.encode!(update)])

  defp notify_configuration_hooks(s, cfg, head) do
    if head != s.head do
      next = %{s | cfg: cfg}
      for target <- cfg["hooks"], Policy.active?(cfg, target),
        do: enqueue(next, "$hook", target, %{"type" => "configuration_changed", "head" => head})
    end
  end

  defp expire_admin_update(%{admin_update: %{"phase" => "applying", "deadline" => deadline} = update} = s) do
    if now() >= deadline, do: revert_admin_update(s, update), else: s
  end
  defp expire_admin_update(s), do: s

  defp finish_admin_update(%{admin_update: update} = s) do
    Store.transaction(s.db, fn ->
      Store.query(s.db, "DELETE FROM admin_update WHERE id=1")
      notify_configuration_hooks(%{s | head: update["before_head"]}, s.cfg, s.head)
      Store.audit(s.db, "$runtime", "admin_update_ready", %{"head" => s.head, "phase" => update["phase"]})
      Store.event(s.db, "$runtime", "admin_update_ready", "管理経路の準備完了", "done", nil, update["proposal"])
    end)
    send(self(), :reconcile)
    sync_sleep(%{s | admin_update: nil})
  end

  defp revert_admin_update(s, update) do
    cfg = bind_runtimes(update["before"], s.cfg["runtime_bindings"])
    cfg = update_in(cfg["containers"], fn containers ->
      Map.new(containers, fn {name, d} ->
        renew = name in ~w(root auth) or d["generation"] != s.cfg["containers"][name]["generation"]
        {name, if(renew, do: Map.put(d, "generation", Policy.token()), else: d)}
      end)
    end)
    epoch = s.epoch + 1
    title = "Revert administration update"
    reason = update["failure"] || "admin_readiness_timeout"
    head = ConfigGit.commit(s.repo, Snapshot.files(cfg), [s.head], title <> "\n\n" <> reason)
    recovery = %{"phase" => "recovering", "before_head" => update["before_head"], "proposal" => update["proposal"]}
    Store.transaction(s.db, fn ->
      Store.query(s.db, "UPDATE config SET epoch=?,document=? WHERE id=1", [epoch, Jason.encode!(cfg)])
      Store.query(s.db, "UPDATE config_head SET commit_hash=? WHERE id=1", [head])
      save_admin_update(s.db, recovery)
      if update["proposal"] do
        Store.query(s.db, "UPDATE proposals SET status='pending',decided=NULL,selected=NULL WHERE id=?", [update["proposal"]])
      end
      Store.record_task_revisions(s.db, epoch, cfg, s.repo, head, s.cfg)
      Store.query(s.db, "UPDATE schedule SET nonce=NULL,epoch=NULL WHERE id=1")
      prune_messages(s, cfg)
      prune_sleep(s, cfg)
      Store.audit(s.db, "$runtime", "admin_update_reverted", %{"failed_head" => s.head,
        "before_head" => update["before_head"], "head" => head, "reason" => reason, "proposal" => update["proposal"]})
      Store.event(s.db, "$runtime", "admin_update_reverted", "管理経路の更新を取り消しました: " <> reason,
        "error", nil, update["proposal"])
    end)
    ConfigGit.publish(s.repo, head)
    Logger.warning("Administration update reverted: #{s.head} -> #{head} (#{reason})")
    results = Map.new(for {_, d} <- cfg["types"], [result] <- Store.query(s.db,
      "SELECT result FROM builds WHERE revision=?", [d["revision"]]), do: {d["revision"], Jason.decode!(result)})
    configuration_committed(%{s | head: head, admin_update: recovery, build_results: results}, cfg, epoch)
  end

  defp prune_sleep(s, cfg) do
    for {name, d} <- s.cfg["containers"], Map.has_key?(s[:sleep] || %{}, d["storage"]) do
      next = cfg["containers"][name]
      unless next && next["running"] && next["storage"] == d["storage"] && next["generation"] == d["generation"] do
        Store.query(s.db, "DELETE FROM container_sleep WHERE storage=?", [d["storage"]])
      end
    end
  end

  defp prune_messages(s, cfg) do
    for [from, to] <- Store.query(s.db, "SELECT DISTINCT sender,target FROM messages") do
      if (from=="$hook" and (to not in cfg["hooks"] or Policy.identity(s.cfg,to) != Policy.identity(cfg,to))) or (from != "$hook" and (not Policy.allowed?(cfg, "messages", from, to) or
         Policy.identity(s.cfg, from) != Policy.identity(cfg, from) or Policy.identity(s.cfg, to) != Policy.identity(cfg, to))) do
        Store.query(s.db, "DELETE FROM messages WHERE sender=? AND target=?", [from, to])
      end
    end
  end

  defp own_parent(s, name, id) when is_integer(id) and id > 0 and id <= 9_223_372_036_854_775_807 do
    case Store.query(s.db, "SELECT id FROM events WHERE id=? AND actor=?", [id, name]) do
      [[^id]] -> id
      _ -> nil
    end
  end
  defp own_parent(_, _, _), do: nil

  defp enqueue(s, sender, target, body, parent \\ nil) do
    encoded = Jason.encode!(body)
    event_id = Store.event(s.db, sender, "message_sent", nil, "done", parent, target)
    identity = if sender in ["$scheduler","$hook"], do: %{"type" => sender, "instance" => nil, "subtype" => nil, "id" => nil}, else: Policy.identity(s.cfg, sender)
    Store.query(s.db, "INSERT INTO messages(sender,target,body,event_id,source_identity) VALUES(?,?,?,?,?)", [sender, target, encoded, event_id, Jason.encode!(identity)])
    Store.query(s.db, "DELETE FROM container_sleep WHERE storage=?", [s.cfg["containers"][target]["storage"]])
    ok()
  end

  defp schedule(s) do
    if settings = s.cfg["scheduler"] do
      [[last, _nonce]] = Store.query(s.db, "SELECT last_at,nonce FROM schedule WHERE id=1")
      if now() >= last + settings["minutes"] * 60 and Policy.active?(s.cfg, settings["decider"]) do
        Store.transaction(s.db, fn ->
          nonce = Policy.token()
          Store.query(s.db, "DELETE FROM messages WHERE sender='$scheduler' AND target=?", [settings["decider"]])
          case enqueue(s, "$scheduler", settings["decider"], %{"type" => "decide", "nonce" => nonce, "targets" => settings["targets"]}) do
            %{"ok" => true} -> Store.query(s.db, "UPDATE schedule SET last_at=?,nonce=?,epoch=? WHERE id=1", [now(), nonce, s.epoch])
            _ -> :ok
          end
        end)
      end
    end
  end

  defp stream(s, name, %{"op" => "accept"}, sock) do
    if Policy.container(s.cfg, name)["manifest"]["kind"] == "service" do
      case Map.get(s.waiting, name, []) do
        [] -> wait_socket(s, :offers, name, sock)
        [{caller, source, parent} | rest] ->
          s = %{s | waiting: Map.put(s.waiting, name, rest)}
          connect_peers(s, source, name, parent, caller, sock)
      end
    else
      reject_socket(s, sock, "accept_denied")
    end
  end

  defp stream(s, name, %{"op" => "connect", "to" => target} = request, sock) do
    target = Policy.target(target)
    if connection_allowed?(s, name, target) do
      s = wake(s, target)
      parent = own_parent(s, name, request["parent"])
      case Map.get(s.offers, target, []) do
        [] -> wait_socket(s, :waiting, target, {sock, name, parent})
        [peer | rest] ->
          s = %{s | offers: Map.put(s.offers, target, rest)}
          connect_peers(s, name, target, parent, sock, peer)
      end
    else
      reject_socket(s, sock, "service_denied")
    end
  end

  defp stream(s, _, _, sock), do: reject_socket(s, sock, "invalid_stream")

  defp wait_socket(s, key, target, entry) do
    sock = if key == :waiting, do: elem(entry, 0), else: entry
    case :inet.setopts(sock, active: :once) do
      :ok -> Map.update!(s, key, &Map.update(&1, target, [entry], fn entries -> entries ++ [entry] end))
      _ -> :gen_tcp.close(sock); s
    end
  end

  defp connect_peers(s, source, target, parent, caller, peer) do
    with :ok <- :inet.setopts(caller, active: false),
         :ok <- :inet.setopts(peer, active: false),
         {:ok, pid} <- Relay.start(caller, peer, Map.put(stream_identity(s, source), "scope", connection_scopes(s, source, target))) do
      if Map.get(Policy.container(s.cfg, target)["manifest"], "trace_connections", true) do
        Store.event(s.db, source, "service_connected", nil, "done", parent, target)
      end
      %{s | relays: Map.put(s.relays, Process.monitor(pid), {pid, source, target})}
    else
      _ -> :gen_tcp.close(caller); :gen_tcp.close(peer); s
    end
  end

  defp reject_socket(s, sock, reason) do
    Gateway.send_json(sock, err(reason))
    :gen_tcp.close(sock)
    s
  end

  defp forget_socket(s, sock) do
    offers = Map.new(s.offers, fn {name, entries} -> {name, Enum.reject(entries, &(&1 == sock))} end)
    waiting = Map.new(s.waiting, fn {name, entries} -> {name, Enum.reject(entries, &(elem(&1, 0) == sock))} end)
    %{s | offers: offers, waiting: waiting}
  end

  defp close_invalid_streams(previous, next) do
    same = fn name -> stream_identity(previous, name) == stream_identity(next, name) end
    valid = fn source, target ->
      same.(source) and same.(target) and Policy.active?(next.cfg, target) and
        connection_allowed?(next, source, target) and
        connection_scopes(previous, source, target) == connection_scopes(next, source, target)
    end
    offers = Map.new(previous.offers, fn {name, sockets} ->
      if same.(name) and Policy.active?(next.cfg, name) do
        {name, sockets}
      else
        for sock <- sockets, do: :gen_tcp.close(sock)
        {name, []}
      end
    end)
    waiting = Map.new(Map.get(previous, :waiting, %{}), fn {target, entries} ->
      {target, Enum.filter(entries, fn {sock, source, _} ->
        if valid.(source, target), do: true, else: (:gen_tcp.close(sock); false)
      end)}
    end)
    relays = Map.filter(previous.relays, fn {ref, {pid, source, target}} ->
      if valid.(source, target) do
        true
      else
        Process.demonitor(ref, [:flush])
        Process.unlink(pid)
        Process.exit(pid, :kill)
        false
      end
    end)
    Map.merge(next, %{offers: offers, waiting: waiting, relays: relays})
  end
end

defmodule Curatorium.Core do
  use GenServer
  alias Curatorium.{Store, Policy, Runtime, Gateway, Relay}

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  def init(_) do
    runtime = Runtime.init()
    db = Store.open(Path.join(runtime.data, "curatorium.sqlite3"))
    {epoch, cfg} = load_config(db)
    Store.transaction(db, fn -> Store.record_task_revisions(db, epoch, cfg) end)
    state = %{db: db, epoch: epoch, cfg: cfg, runtime: runtime, offers: %{}, relays: %{}}
    send(self(), :tick)
    {:ok, state}
  end

  defp load_config(db) do
    case Store.query(db, "SELECT epoch, document FROM config WHERE id=1") do
      [[epoch, doc]] -> {epoch, Jason.decode!(doc)}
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
          true = c["action"] in ["access", "message_access", "scheduler", "privilege"]
          {:ok, acc} = Policy.apply_change(acc, c)
          acc
        end)
        Store.transaction(db, fn ->
          Store.query(db, "INSERT INTO config VALUES(1,0,?)", [Jason.encode!(cfg)])
          Store.record_task_revisions(db, 0, cfg)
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

  def handle_call({:rpc, {name, _} = actor, request}, _from, s) do
    if actor?(s, actor) do
      {result, s} = rpc(s, name, request)
      {:reply, result, s}
    else
      {:reply, err("inactive_identity"), s}
    end
  end

  def handle_call({:stream, {name, _} = actor, request, sock}, _, s) do
    s = if actor?(s, actor), do: stream(s, name, request, sock), else: reject_socket(s, sock, "inactive_identity")
    {:reply, :ok, s}
  end

  def handle_info(:tick, s) do
    s = expire_offers(s)
    s = %{s | runtime: Runtime.reconcile(s.runtime, s.cfg)}
    schedule(s)
    Process.send_after(self(), :tick, 5_000)
    {:noreply, s}
  end

  def handle_info(:reconcile, s), do: {:noreply, %{s | runtime: Runtime.reconcile(s.runtime, s.cfg)}}
  def handle_info({:DOWN, ref, :process, _pid, _reason}, s), do: {:noreply, %{s | relays: Map.delete(s.relays, ref)}}

  defp rpc(s, name, %{"op" => "send", "to" => target, "body" => body} = request) do
    if [name, target] in s.cfg["messages"] and Policy.active?(s.cfg, target) do
      {Store.transaction(s.db, fn -> enqueue(s, name, target, body, own_parent(s, name, request["parent"])) end), s}
    else
      {err("message_denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "receive"}) do
    result = Store.transaction(s.db, fn ->
      case Store.query(s.db, "SELECT id,sender,body,event_id FROM messages WHERE target=? ORDER BY id LIMIT 1", [name]) do
        [] -> ok(nil)
        [[id, sender, body, event_id]] ->
          Store.query(s.db, "DELETE FROM messages WHERE id=?", [id])
          received = Store.event(s.db, name, "message_received", nil, "done", event_id, sender)
          ok(%{"id" => id, "from" => sender, "body" => Jason.decode!(body), "event_id" => received})
      end
    end)
    {result, s}
  end

  defp rpc(s, name, %{"op" => "activity", "title" => title, "state" => state} = request)
      when is_binary(title) and byte_size(title) in 1..512 and state in ["start", "progress", "done", "error"] do
    parent = own_parent(s, name, request["parent"])
    [[count]] = Store.query(s.db, "SELECT count(*) FROM events WHERE actor=? AND at>=?", [name, now() - 60])
    if count < 120 and (request["parent"] == nil or parent != nil) do
      {ok(Store.event(s.db, name, "activity", title, state, parent, nil)), s}
    else
      {err("activity_limit_or_invalid_parent"), s}
    end
  end

  defp rpc(s, name, %{"op" => "events_read"}) do
    if Policy.privileged?(s.cfg, name, "events:read"), do: {ok(Store.events(s.db, nil)), s}, else: {err("events_denied"), s}
  end

  defp rpc(s, name, %{"op" => "events_stream", "after" => cursor}) when is_integer(cursor) and cursor >= 0 and cursor <= 9_223_372_036_854_775_807 do
    if Policy.privileged?(s.cfg, name, "events:stream"), do: {ok(Store.events(s.db, cursor)), s}, else: {err("events_denied"), s}
  end

  defp rpc(s, name, %{"op" => "shared_list"}) do
    if s.cfg["containers"][name]["manifest"]["shared"] do
      {ok(Enum.map(Store.query(s.db, "SELECT name FROM shared_files ORDER BY name"), &hd/1)), s}
    else
      {err("shared_denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "shared_get", "name" => file}) do
    if s.cfg["containers"][name]["manifest"]["shared"] and Policy.filename?(file) do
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
      when is_binary(contents) and byte_size(contents) <= 100_000 do
    if s.cfg["containers"][name]["manifest"]["shared"] and Policy.filename?(file) do
      [[count]] = Store.query(s.db, "SELECT count(*) FROM shared_files")
      exists = Store.query(s.db, "SELECT name FROM shared_files WHERE name=?", [file]) != []
      if count < 128 or exists do
        Store.query(s.db, "INSERT INTO shared_files VALUES(?,?) ON CONFLICT(name) DO UPDATE SET contents=excluded.contents", [file, contents])
        {ok(), s}
      else
        {err("shared_limit"), s}
      end
    else
      {err("shared_denied_or_invalid_name"), s}
    end
  end

  defp rpc(s, name, %{"op" => "propose", "change" => %{"action" => action} = change}) do
    with true <- action in Policy.actions(),
         true <- Policy.privileged?(s.cfg, name, "propose:" <> action),
         {:ok, _} <- Policy.apply_change(s.cfg, change),
         [[count]] <- Store.query(s.db, "SELECT count(*) FROM proposals WHERE status='pending'"),
         true <- count < 64,
         [] <- Store.query(s.db, "SELECT id FROM proposals WHERE actor=? AND created>? LIMIT 1", [name, now() - 60]) do
      id = Policy.token()
      Store.transaction(s.db, fn ->
        Store.query(s.db, "INSERT INTO proposals(id,epoch,actor,change,status,created) VALUES(?,?,?,?,'pending',?)",
          [id, s.epoch, name, Jason.encode!(change), now()])
        Store.audit(s.db, name, "proposed", %{"id" => id, "action" => action})
        Store.event(s.db, name, "change_proposed", nil, "done", nil, action)
      end)
      {ok(id), s}
    else
      {:error, reason} -> {err(reason), s}
      _ -> {err("proposal_denied_or_rate_limited"), s}
    end
  end

  defp rpc(s, name, %{"op" => "design_context"}) do
    if Policy.privileged?(s.cfg, name, "inspect:design") do
      defs = Map.new(s.cfg["containers"], fn {n, d} ->
        {n, Map.merge(Map.take(d, ["running"]), Map.take(d["manifest"], ~w(kind image network shared endpoint protocol)))}
      end)
      proposals = Store.query(s.db, "SELECT id,status FROM proposals WHERE actor=? ORDER BY created DESC LIMIT 10", [name])
      {ok(%{"epoch" => s.epoch, "containers" => defs, "runtime" => s.runtime.status,
        "privileges" => s.cfg["privileges"], "access" => s.cfg["access"], "messages" => s.cfg["messages"],
        "scheduler" => s.cfg["scheduler"], "proposals" => Enum.map(proposals, fn [id, status] ->
          %{"id" => id, "status" => status}
        end)}), s}
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "design_definition", "name" => target}) when is_binary(target) do
    definition = s.cfg["containers"][target]
    if Policy.privileged?(s.cfg, name, "inspect:design") and definition != nil and
       (target == name or (definition["manifest"]["endpoint"] == nil and target not in ["root", "auth", "llm"])) do
      {ok(definition), s}
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "status"}) do
    if root_privilege?(s, name, "inspect") do
      defs = Map.new(s.cfg["containers"], fn {n, d} ->
        {n, Map.merge(Map.drop(d, ["manifest"]), Map.take(d["manifest"], ~w(kind image network shared endpoint)))}
      end)
      {ok(%{"epoch" => s.epoch, "containers" => defs, "runtime" => s.runtime.status,
        "privileges" => s.cfg["privileges"], "access" => s.cfg["access"], "messages" => s.cfg["messages"],
        "scheduler" => s.cfg["scheduler"]}), s}
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "definition", "name" => target}) do
    if root_privilege?(s, name, "inspect"), do: {ok(s.cfg["containers"][target]), s}, else: {err("denied"), s}
  end

  defp rpc(s, name, %{"op" => "task_history", "name" => target}) when is_binary(target) do
    if root_privilege?(s, name, "inspect") and Policy.task_snapshot(s.cfg, target) != nil do
      rows = Store.query(s.db, "SELECT epoch,at FROM task_revisions WHERE name=? ORDER BY epoch DESC LIMIT 100", [target])
      {ok(%{"epoch" => s.epoch, "revisions" => Enum.map(rows, fn [epoch, at] -> %{"epoch" => epoch, "at" => at} end)}), s}
    else
      {err("denied_or_not_task"), s}
    end
  end

  defp rpc(s, name, %{"op" => "task_revision", "name" => target, "revision" => revision})
      when is_binary(target) and is_integer(revision) and revision >= 0 and revision <= 9_223_372_036_854_775_807 do
    if root_privilege?(s, name, "inspect") and Policy.task_snapshot(s.cfg, target) != nil do
      case Store.task_revision(s.db, target, revision) do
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
        case Store.task_revision(s.db, target, revision) do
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
      rows = Store.query(s.db, "SELECT id,epoch,actor,status,created,decided FROM proposals ORDER BY created DESC LIMIT 100")
      {ok(Enum.map(rows, fn [id, epoch, actor, status, created, decided] ->
        %{"id" => id, "epoch" => epoch, "actor" => actor, "status" => status, "created" => created, "decided" => decided}
      end)), s}
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "proposal", "id" => id}) when is_binary(id) do
    if root_privilege?(s, name, "inspect"), do: {ok(proposal(s, id)), s}, else: {err("denied"), s}
  end

  defp rpc(s, name, %{"op" => "audit"}) do
    if root_privilege?(s, name, "inspect") do
      rows = Store.query(s.db, "SELECT at,actor,event,detail FROM audit ORDER BY id DESC LIMIT 100")
      {ok(Enum.map(rows, fn [at, actor, event, detail] ->
        %{"at" => at, "actor" => actor, "event" => event, "detail" => Jason.decode!(detail)}
      end)), s}
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "record_review", "id" => id, "review" => review})
      when is_binary(id) and is_binary(review) and byte_size(review) in 1..24_000 do
    p = proposal(s, id)
    if root_privilege?(s, name, "review") and p != nil and p["status"] == "pending" and p["epoch"] == s.epoch do
      Store.transaction(s.db, fn ->
        Store.query(s.db, "UPDATE proposals SET review=? WHERE id=? AND status='pending' AND epoch=?",
          [review, id, s.epoch])
        Store.audit(s.db, name, "review_recorded", %{"id" => id})
      end)
      {ok(), s}
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "decide", "id" => id, "approve" => approve} = request)
      when is_binary(id) and is_boolean(approve) do
    p = proposal(s, id)
    if p && p["status"] == "pending" && root_privilege?(s, name, "approve:" <> p["change"]["action"]) &&
      (not approve or (is_binary(p["review"]) and digest(p["review"]) == request["review_digest"])) do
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

  defp digest(text), do: Base.encode16(:crypto.hash(:sha256, text), case: :lower)

  defp root_privilege?(s, name, privilege), do: name == "root" and Policy.privileged?(s.cfg, name, privilege)

  defp proposal(s, id) do
    case Store.query(s.db, "SELECT id,epoch,actor,change,review,status,created,decided FROM proposals WHERE id=?", [id]) do
      [[id, epoch, actor, change, review, status, created, decided]] ->
        %{"id" => id, "epoch" => epoch, "actor" => actor, "change" => Jason.decode!(change),
          "review" => review, "status" => status, "created" => created, "decided" => decided}
      [] -> nil
    end
  end

  defp decide(s, name, p, false) do
    Store.transaction(s.db, fn ->
      Store.query(s.db, "UPDATE proposals SET status='rejected',decided=? WHERE id=?", [now(), p["id"]])
      Store.audit(s.db, name, "rejected", %{"id" => p["id"]})
      Store.event(s.db, name, "change_rejected", nil, "done", nil, p["change"]["action"])
    end)
    {ok(), s}
  end

  defp decide(s, name, p, true) do
    with true <- p["epoch"] == s.epoch,
         true <- is_binary(p["review"]),
         true <- now() - p["created"] >= 30,
         true <- Policy.privileged?(s.cfg, p["actor"], "propose:" <> p["change"]["action"]),
         {:ok, cfg} <- Policy.apply_change(s.cfg, p["change"]) do
      epoch = s.epoch + 1
      Store.transaction(s.db, fn ->
        Store.query(s.db, "UPDATE config SET epoch=?,document=? WHERE id=1", [epoch, Jason.encode!(cfg)])
        Store.record_task_revisions(s.db, epoch, cfg)
        Store.query(s.db, "UPDATE proposals SET status='approved',decided=? WHERE id=?", [now(), p["id"]])
        Store.query(s.db, "UPDATE proposals SET status='stale',decided=? WHERE status='pending'", [now()])
        Store.query(s.db, "UPDATE schedule SET nonce=NULL,epoch=NULL WHERE id=1")
        Store.query(s.db, "DELETE FROM messages WHERE sender='$scheduler'")
        case p["change"] do
          %{"action" => "message_access", "allow" => false, "from" => f, "to" => t} ->
            Store.query(s.db, "DELETE FROM messages WHERE sender=? AND target=?", [f, t])
          %{"action" => "define", "manifest" => %{"name" => n}} ->
            Store.query(s.db, "DELETE FROM messages WHERE sender=? OR target=?", [n, n])
          %{"action" => "state", "name" => n} ->
            Store.query(s.db, "DELETE FROM messages WHERE sender=? OR target=?", [n, n])
          _ -> :ok
        end
        Store.audit(s.db, name, "approved", %{"id" => p["id"], "epoch" => epoch})
        Store.event(s.db, name, "change_approved", nil, "done", nil, p["change"]["action"])
      end)
      s = close_streams(s)
      send(self(), :reconcile)
      {ok(%{"epoch" => epoch, "runtime" => "reconciling"}), %{s | cfg: cfg, epoch: epoch}}
    else
      _ -> {err("approval_requires_current_review_authorization_and_delay"), s}
    end
  end

  defp rollback_task(s, actor, target, revision, cfg) do
    epoch = s.epoch + 1
    Store.transaction(s.db, fn ->
      Store.query(s.db, "UPDATE config SET epoch=?,document=? WHERE id=1", [epoch, Jason.encode!(cfg)])
      Store.record_task_revisions(s.db, epoch, cfg)
      Store.query(s.db, "UPDATE proposals SET status='stale',decided=? WHERE status='pending'", [now()])
      Store.query(s.db, "UPDATE schedule SET nonce=NULL,epoch=NULL WHERE id=1")
      Store.query(s.db, "DELETE FROM messages WHERE sender='$scheduler' OR sender=? OR target=?", [target, target])
      Store.audit(s.db, actor, "task_rolled_back", %{"name" => target, "revision" => revision, "epoch" => epoch})
      Store.event(s.db, actor, "task_rolled_back", nil, "done", nil, target)
    end)
    s = close_streams(s)
    send(self(), :reconcile)
    {ok(%{"epoch" => epoch, "runtime" => "reconciling"}), %{s | cfg: cfg, epoch: epoch}}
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
    [[count]] = Store.query(s.db, "SELECT count(*) FROM messages WHERE target=?", [target])
    if byte_size(encoded) <= 32_768 and count < 128 do
      event_id = Store.event(s.db, sender, "message_sent", nil, "done", parent, target)
      Store.query(s.db, "INSERT INTO messages(sender,target,body,event_id) VALUES(?,?,?,?)", [sender, target, encoded, event_id])
      ok()
    else
      err("message_limit")
    end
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
    offers = Map.get(s.offers, name, [])
    if s.cfg["containers"][name]["manifest"]["kind"] == "service" and length(offers) < 8 do
      %{s | offers: Map.put(s.offers, name, offers ++ [{sock, System.monotonic_time(:second)}])}
    else
      reject_socket(s, sock, "accept_denied_or_busy")
    end
  end

  defp stream(s, name, %{"op" => "connect", "to" => target} = request, sock) do
    cond do
      not ([name, target] in s.cfg["access"]) or not Policy.active?(s.cfg, target) ->
        reject_socket(s, sock, "service_denied")
      map_size(s.relays) >= 64 ->
        reject_socket(s, sock, "relay_limit")
      true ->
        case Map.get(s.offers, target, []) do
          [] -> reject_socket(s, sock, "service_unavailable")
          [{peer, _} | rest] ->
            s = %{s | offers: Map.put(s.offers, target, rest)}
            case Relay.start(sock, peer, name) do
              {:ok, pid} ->
                if Map.get(s.cfg["containers"][target]["manifest"], "trace_connections", true) do
                  Store.event(s.db, name, "service_connected", nil, "done", own_parent(s, name, request["parent"]), target)
                end
                %{s | relays: Map.put(s.relays, Process.monitor(pid), pid)}
              _ -> s
            end
        end
    end
  end

  defp stream(s, _, _, sock), do: reject_socket(s, sock, "invalid_stream")

  defp reject_socket(s, sock, reason) do
    Gateway.send_json(sock, err(reason))
    :gen_tcp.close(sock)
    s
  end

  defp expire_offers(s) do
    offers = Map.new(s.offers, fn {name, offers} ->
      {expired, remaining} = Enum.split_with(offers, fn {_, ts} -> System.monotonic_time(:second) - ts >= 30 end)
      for {sock, _} <- expired, do: :gen_tcp.close(sock)
      {name, remaining}
    end)
    %{s | offers: offers}
  end

  defp close_streams(s) do
    for {_name, offers} <- s.offers, {sock, _} <- offers, do: :gen_tcp.close(sock)
    for {ref, pid} <- s.relays do
      Process.demonitor(ref, [:flush])
      Process.unlink(pid)
      Process.exit(pid, :kill)
    end
    %{s | offers: %{}, relays: %{}}
  end
end

defmodule Curatorium.Core do
  use GenServer
  alias Curatorium.{Store, Policy, Runtime, Gateway, Relay}

  def start_link(_), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  def init(_) do
    db = Store.open(Path.join(Runtime.data_dir(), "curatorium.sqlite3"))
    {epoch, cfg} = load_config(db)
    Store.transaction(db, fn -> Store.record_task_revisions(db, epoch, cfg) end)
    state = %{db: db, epoch: epoch, cfg: cfg, runtime: %{status: %{}, inflight: nil}, offers: %{}, waiting: %{}, relays: %{}}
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

  def handle_call({:runtime_current, epoch}, _, s), do: {:reply, epoch == s.epoch, s}

  def handle_info(:tick, s) do
    schedule(s)
    Process.send_after(self(), :tick, 5_000)
    {:noreply, request_reconcile(s)}
  end

  def handle_info(:reconcile, s), do: {:noreply, request_reconcile(s)}
  def handle_info({:runtime_status, epoch, name, status}, s) do
    if s.runtime.inflight == epoch and s.epoch == epoch do
      {:noreply, put_in(s.runtime.status[name], status)}
    else
      {:noreply, s}
    end
  end
  def handle_info({:runtime_finished, epoch}, s) do
    if s.runtime.inflight == epoch do
      s = put_in(s.runtime.inflight, nil)
      {:noreply, if(epoch == s.epoch, do: s, else: request_reconcile(s))}
    else
      {:noreply, s}
    end
  end
  def handle_info({:DOWN, ref, :process, _pid, _reason}, s), do: {:noreply, %{s | relays: Map.delete(s.relays, ref)}}

  def handle_info({:tcp_closed, sock}, s), do: {:noreply, forget_socket(s, sock)}
  def handle_info({:tcp_error, sock, _}, s) do
    :gen_tcp.close(sock)
    {:noreply, forget_socket(s, sock)}
  end
  def handle_info({:tcp, sock, _}, s) do
    :gen_tcp.close(sock)
    {:noreply, forget_socket(s, sock)}
  end

  defp request_reconcile(%{runtime: %{inflight: nil}} = s) do
    GenServer.cast(Runtime, {:reconcile, self(), s.epoch, s.cfg})
    put_in(s.runtime.inflight, s.epoch)
  end
  defp request_reconcile(s), do: s

  defp configuration_committed(s, cfg, epoch) do
    s = close_streams(s)
    status = Map.new(cfg["containers"], fn {name, definition} ->
      unchanged = s.cfg["containers"][name] == definition and
        Runtime.proxy_enabled?(s.cfg, name) == Runtime.proxy_enabled?(cfg, name)
      {name, if(unchanged, do: Map.get(s.runtime.status, name, "reconciling"), else: "reconciling")}
    end)
    send(self(), :reconcile)
    %{s | cfg: cfg, epoch: epoch, runtime: %{s.runtime | status: status}}
  end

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
      when is_binary(title) and title != "" and state in ["start", "progress", "done", "error"] do
    parent = own_parent(s, name, request["parent"])
    if request["parent"] == nil or parent != nil do
      {ok(Store.event(s.db, name, "activity", title, state, parent, nil)), s}
    else
      {err("activity_invalid_parent"), s}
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
      when is_binary(contents) do
    if s.cfg["containers"][name]["manifest"]["shared"] and Policy.filename?(file) do
      Store.query(s.db, "INSERT INTO shared_files VALUES(?,?) ON CONFLICT(name) DO UPDATE SET contents=excluded.contents", [file, contents])
      {ok(), s}
    else
      {err("shared_denied_or_invalid_name"), s}
    end
  end

  defp rpc(s, name, %{"op" => "propose"} = request) do
    changes = request["changes"]
    title = request["title"] || "構成変更"
    with true <- is_binary(title) and String.trim(title) != "",
         true <- request["expected_epoch"] == nil or request["expected_epoch"] == s.epoch,
         true <- authorized_changes?(s, name, changes, "propose:"),
         {:ok, _} <- Policy.apply_changes(s.cfg, changes) do
      id = Policy.token()
      Store.transaction(s.db, fn ->
        Store.query(s.db, "INSERT INTO proposals(id,epoch,actor,change,status,created,title) VALUES(?,?,?,?,'pending',?,?)",
          [id, s.epoch, name, Jason.encode!(changes), now(), title])
        Store.audit(s.db, name, "proposed", %{"id" => id, "title" => title})
        Store.event(s.db, name, "change_proposed", title, "done", own_parent(s, name, request["parent"]), id)
      end)
      {ok(id), s}
    else
      {:error, reason} -> {err(reason), s}
      _ -> {err("proposal_denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "apply_changes", "changes" => changes} = request) do
    title = request["title"] || "管理者による構成変更"
    with true <- name == "root" and is_binary(title) and String.trim(title) != "",
         true <- request["expected_epoch"] == s.epoch,
         true <- authorized_changes?(s, name, changes, "approve:"),
         {:ok, cfg} <- Policy.apply_changes(s.cfg, changes) do
      apply_configuration(s, name, cfg, changes, title, nil)
    else
      {:error, reason} -> {err(reason), s}
      _ -> {err("direct_change_denied_or_stale"), s}
    end
  end

  defp rpc(s, name, %{"op" => "proposal_review", "id" => id}) when is_binary(id) do
    case proposal(s, id) do
      %{"actor" => ^name} = p ->
        {ok(Map.take(p, ["id", "title", "status", "review", "epoch", "review_required"])), s}
      _ -> {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "design_context"}) do
    if Policy.privileged?(s.cfg, name, "inspect:design") do
      defs = Map.new(s.cfg["containers"], fn {n, d} ->
        {n, Map.merge(Map.take(d, ["running"]), Map.take(d["manifest"], ~w(kind image network shared workspace endpoint protocol)))}
      end)
      proposals = Store.query(s.db, "SELECT id,status,title FROM proposals WHERE actor=? ORDER BY created DESC", [name])
      {ok(%{"epoch" => s.epoch, "containers" => defs, "runtime" => s.runtime.status,
        "privileges" => s.cfg["privileges"], "access" => s.cfg["access"], "messages" => s.cfg["messages"],
        "scheduler" => s.cfg["scheduler"], "proposals" => Enum.map(proposals, fn [id, status, title] ->
          %{"id" => id, "status" => status, "title" => title}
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
        {n, Map.merge(Map.drop(d, ["manifest"]), Map.take(d["manifest"], ~w(kind image network shared workspace endpoint)))}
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
      rows = Store.query(s.db, "SELECT epoch,at FROM task_revisions WHERE name=? ORDER BY epoch DESC", [target])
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
      rows = Store.query(s.db, "SELECT id,epoch,actor,status,created,decided,title FROM proposals ORDER BY created DESC")
      {ok(Enum.map(rows, fn [id, epoch, actor, status, created, decided, title] ->
        %{"title" => title, "id" => id, "epoch" => epoch, "actor" => actor, "status" => status, "created" => created, "decided" => decided}
      end)), s}
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "proposal", "id" => id}) when is_binary(id) do
    if root_privilege?(s, name, "inspect"), do: {ok(proposal(s, id)), s}, else: {err("denied"), s}
  end

  defp rpc(s, name, %{"op" => "audit"} = request) do
    if root_privilege?(s, name, "inspect") do
      {history_page(request, fn before, limit -> Store.audit_page(s.db, before, limit) end), s}
    else
      {err("denied"), s}
    end
  end

  defp rpc(s, name, %{"op" => "record_review", "id" => id, "review" => review} = request)
      when is_binary(id) and is_binary(review) and byte_size(review) > 0 do
    p = proposal(s, id)
    if root_privilege?(s, name, "review") and p != nil and p["status"] == "pending" and p["epoch"] == s.epoch and request["epoch"] == s.epoch do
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
    if p && p["status"] == "pending" && name == "root" &&
      authorized_changes?(s, name, p["changes"], "approve:") &&
      (not approve or (request["expected_epoch"] == s.epoch and p["epoch"] == s.epoch and
        (not p["review_required"] or matching_review?(p, request)))) do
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
      %{"action" => action} -> action in Policy.actions() and Policy.privileged?(s.cfg, name, prefix <> action)
      _ -> false
    end)
  end
  defp authorized_changes?(_, _, _, _), do: false

  defp proposal(s, id) do
    case Store.query(s.db, "SELECT id,epoch,actor,change,review,status,created,decided,title FROM proposals WHERE id=?", [id]) do
      [[id, epoch, actor, change, review, status, created, decided, title]] ->
        changes = Jason.decode!(change)
        %{"id" => id, "epoch" => epoch, "actor" => actor, "changes" => changes,
          "title" => title, "review_required" => Policy.review_required?(changes),
          "review" => review, "status" => status, "created" => created, "decided" => decided}
      [] -> nil
    end
  end

  defp decide(s, name, p, false) do
    Store.transaction(s.db, fn ->
      Store.query(s.db, "UPDATE proposals SET status='rejected',decided=? WHERE id=?", [now(), p["id"]])
      Store.audit(s.db, name, "rejected", %{"id" => p["id"]})
      Store.event(s.db, name, "change_rejected", p["title"], "done", nil, p["id"])
    end)
    {ok(), s}
  end

  defp decide(s, name, p, true) do
    with true <- authorized_changes?(s, p["actor"], p["changes"], "propose:"),
         {:ok, cfg} <- Policy.apply_changes(s.cfg, p["changes"]) do
      apply_configuration(s, name, cfg, p["changes"], p["title"], p["id"])
    else
      _ -> {err("approval_requires_current_review_authorization"), s}
    end
  end

  defp apply_configuration(s, actor, cfg, changes, title, proposal_id) do
    epoch = s.epoch + 1
    Store.transaction(s.db, fn ->
      Store.query(s.db, "UPDATE config SET epoch=?,document=? WHERE id=1", [epoch, Jason.encode!(cfg)])
      Store.record_task_revisions(s.db, epoch, cfg)
      if proposal_id do
        Store.query(s.db, "UPDATE proposals SET status='approved',decided=? WHERE id=?", [now(), proposal_id])
      end
      rebase_pending(s, cfg, epoch)
      Store.query(s.db, "UPDATE schedule SET nonce=NULL,epoch=NULL WHERE id=1")
      Store.query(s.db, "DELETE FROM messages WHERE sender='$scheduler'")
      for change <- changes do
        case change do
          %{"action" => "message_access", "allow" => false, "from" => f, "to" => t} ->
            Store.query(s.db, "DELETE FROM messages WHERE sender=? AND target=?", [f, t])
          %{"action" => "define", "manifest" => %{"name" => n}} ->
            Store.query(s.db, "DELETE FROM messages WHERE sender=? OR target=?", [n, n])
          %{"action" => "state", "name" => n} ->
            Store.query(s.db, "DELETE FROM messages WHERE sender=? OR target=?", [n, n])
          _ -> :ok
        end
      end
      Store.audit(s.db, actor, if(proposal_id, do: "approved", else: "applied_directly"),
        %{"id" => proposal_id, "epoch" => epoch, "title" => title, "changes" => Enum.map(changes, & &1["action"])})
      Store.event(s.db, actor, if(proposal_id, do: "change_approved", else: "change_applied"), title, "done", nil, proposal_id)
    end)
    {ok(%{"epoch" => epoch, "runtime" => "reconciling"}), configuration_committed(s, cfg, epoch)}
  end

  defp rebase_pending(s, cfg, epoch) do
    current = %{s | cfg: cfg}
    for [id, actor, document] <- Store.query(s.db, "SELECT id,actor,change FROM proposals WHERE status='pending'") do
      changes = Jason.decode!(document)
      if authorized_changes?(current, actor, changes, "propose:") and match?({:ok, _}, Policy.apply_changes(cfg, changes)) do
        Store.query(s.db, "UPDATE proposals SET epoch=?,review=NULL WHERE id=?", [epoch, id])
      else
        Store.query(s.db, "UPDATE proposals SET status='stale',decided=? WHERE id=?", [now(), id])
      end
    end
  end

  defp rollback_task(s, actor, target, revision, cfg) do
    epoch = s.epoch + 1
    Store.transaction(s.db, fn ->
      Store.query(s.db, "UPDATE config SET epoch=?,document=? WHERE id=1", [epoch, Jason.encode!(cfg)])
      Store.record_task_revisions(s.db, epoch, cfg)
      rebase_pending(s, cfg, epoch)
      Store.query(s.db, "UPDATE schedule SET nonce=NULL,epoch=NULL WHERE id=1")
      Store.query(s.db, "DELETE FROM messages WHERE sender='$scheduler' OR sender=? OR target=?", [target, target])
      Store.audit(s.db, actor, "task_rolled_back", %{"name" => target, "revision" => revision, "epoch" => epoch})
      Store.event(s.db, actor, "task_rolled_back", nil, "done", nil, target)
    end)
    {ok(%{"epoch" => epoch, "runtime" => "reconciling"}), configuration_committed(s, cfg, epoch)}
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
    Store.query(s.db, "INSERT INTO messages(sender,target,body,event_id) VALUES(?,?,?,?)", [sender, target, encoded, event_id])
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
    if s.cfg["containers"][name]["manifest"]["kind"] == "service" do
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
    if [name, target] in s.cfg["access"] and Policy.active?(s.cfg, target) do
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
         {:ok, pid} <- Relay.start(caller, peer, source) do
      if Map.get(s.cfg["containers"][target]["manifest"], "trace_connections", true) do
        Store.event(s.db, source, "service_connected", nil, "done", parent, target)
      end
      %{s | relays: Map.put(s.relays, Process.monitor(pid), pid)}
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

  defp close_streams(s) do
    for {_name, offers} <- s.offers, sock <- offers, do: :gen_tcp.close(sock)
    for {_name, waiting} <- Map.get(s, :waiting, %{}), {sock, _, _} <- waiting, do: :gen_tcp.close(sock)
    for {ref, pid} <- s.relays do
      Process.demonitor(ref, [:flush])
      Process.unlink(pid)
      Process.exit(pid, :kill)
    end
    Map.merge(s, %{offers: %{}, waiting: %{}, relays: %{}})
  end
end

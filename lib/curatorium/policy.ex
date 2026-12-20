defmodule Curatorium.Policy do
  @actions ~w(define state privilege access message_access scheduler)
  @privileges Enum.flat_map(@actions, &["propose:" <> &1, "approve:" <> &1]) ++ ~w(review inspect inspect:design events:read events:stream)
  def privileges, do: @privileges
  def actions, do: @actions
  def name?(name), do: is_binary(name) and byte_size(name) <= 255 and Regex.match?(~r/\A[a-z][a-z0-9-]*\z/, name)
  def filename?(name), do: is_binary(name) and Regex.match?(~r/\A[a-zA-Z0-9][a-zA-Z0-9._-]*\z/, name)
  def token, do: Base.encode16(:crypto.strong_rand_bytes(16), case: :lower)
  def empty, do: %{"containers" => %{}, "privileges" => %{}, "access" => [], "messages" => [], "scheduler" => nil}
  def active?(cfg, name), do: match?(%{"running" => true}, cfg["containers"][name])
  def privileged?(cfg, name, privilege), do: privilege in Map.get(cfg["privileges"], name, [])

  def manifest?(m) when is_map(m) do
    Map.keys(Map.drop(m, ["trace_connections", "protocol", "workspace"])) |> Enum.sort() ==
      Enum.sort(~w(name kind image command files security network shared endpoint)) and
      name?(m["name"]) and m["kind"] in ~w(task service) and
      is_binary(m["image"]) and Regex.match?(~r/\Asha256:[0-9a-f]{64}\z/, m["image"]) and
      is_list(m["command"]) and m["command"] != [] and
      Enum.all?(m["command"], &(is_binary(&1) and &1 != "" and not String.contains?(&1, <<0>>))) and
      is_map(m["files"]) and map_size(m["files"]) > 0 and
      Enum.all?(m["files"], fn {k, v} ->
        filename?(k) and byte_size(k) <= 255 and is_binary(v)
      end) and is_binary(m["security"]) and String.trim(m["security"]) != "" and
      is_boolean(m["network"]) and (not m["network"] or m["kind"] == "service") and
      is_boolean(m["shared"]) and is_boolean(Map.get(m, "workspace", false)) and
      (not Map.get(m, "workspace", false) or m["name"] in ["shell", "dialogue"]) and m["endpoint"] in [nil, "admin", "user", "auth"] and is_boolean(Map.get(m, "trace_connections", true)) and
      (not Map.has_key?(m, "protocol") or (m["kind"] == "service" and is_binary(m["protocol"]) and String.trim(m["protocol"]) != "")) and
      (m["endpoint"] != "admin" or m["name"] == "root") and
      (m["endpoint"] != "user" or (m["name"] == "dialogue" and m["kind"] == "task")) and
      (m["endpoint"] != "auth" or (m["name"] == "auth" and m["kind"] == "service" and not m["shared"] and not m["network"]))
  end
  def manifest?(_), do: false

  def task_snapshot(cfg, name) do
    case cfg["containers"][name] do
      %{"manifest" => %{"kind" => "task"} = manifest, "running" => running} when name != "root" ->
        %{"manifest" => manifest, "running" => running,
          "privileges" => Enum.sort(Map.get(cfg["privileges"], name, [])),
          "access" => Enum.filter(cfg["access"], fn [from, _] -> from == name end) |> Enum.sort(),
          "messages" => Enum.filter(cfg["messages"], fn [from, to] -> from == name or to == name end) |> Enum.sort()}
      _ -> nil
    end
  end

  def restore_task(cfg, name, %{"manifest" => %{"name" => name, "kind" => "task"} = manifest,
        "running" => running, "privileges" => privileges, "access" => access, "messages" => messages}) do
    if task_snapshot(cfg, name) != nil and
       Enum.all?(access, fn [from, _] -> from == name end) and
       Enum.all?(messages, fn [from, to] -> from == name or to == name end) do
      cfg = %{cfg | "access" => Enum.reject(cfg["access"], fn [from, _] -> from == name end),
        "messages" => Enum.reject(cfg["messages"], fn [from, to] -> from == name or to == name end)}
      changes = [
        %{"action" => "define", "manifest" => manifest},
        %{"action" => "state", "name" => name, "running" => running},
        %{"action" => "privilege", "name" => name, "privileges" => privileges}
      ] ++ Enum.map(access, fn [from, to] ->
        %{"action" => "access", "from" => from, "to" => to, "allow" => true}
      end) ++ Enum.map(messages, fn [from, to] ->
        %{"action" => "message_access", "from" => from, "to" => to, "allow" => true}
      end)
      Enum.reduce_while(changes, {:ok, cfg}, fn change, {:ok, acc} ->
        case apply_change(acc, change) do
          {:ok, next} -> {:cont, {:ok, next}}
          error -> {:halt, error}
        end
      end)
    else
      {:error, "invalid_task_revision"}
    end
  end
  def restore_task(_, _, _), do: {:error, "invalid_task_revision"}

  def changes(change) when is_map(change), do: [change]
  def changes(changes) when is_list(changes), do: changes
  def changes(_), do: []

  def apply_changes(cfg, changes) when is_list(changes) and changes != [] do
    Enum.reduce_while(changes, {:ok, cfg}, fn change, {:ok, acc} ->
      case apply_change(acc, change) do
        {:ok, next} -> {:cont, {:ok, next}}
        error -> {:halt, error}
      end
    end)
  end
  def apply_changes(_, _), do: {:error, "invalid_change"}

  def review_required?(changes), do: Enum.any?(changes, &(&1["action"] != "state"))

  def apply_change(cfg, %{"action" => "define", "manifest" => m} = c) when map_size(c) == 2 do
    if manifest?(m) and
       not Enum.any?(cfg["containers"], fn {n, d} ->
         n != m["name"] and m["endpoint"] != nil and d["manifest"]["endpoint"] == m["endpoint"]
       end) and (m["name"] != "root" or (m["kind"] == "task" and m["endpoint"] == "admin" and not m["shared"])) and
       not (m["kind"] == "task" and Enum.any?(cfg["access"], fn [_, to] -> to == m["name"] end)) and
       not (m["kind"] != "task" and cfg["scheduler"] != nil and
         (cfg["scheduler"]["decider"] == m["name"] or m["name"] in cfg["scheduler"]["targets"])) do
      previous = cfg["containers"][m["name"]]
      definition = %{"manifest" => m, "generation" => token(), "running" => if(previous, do: previous["running"], else: false)}
      {:ok, put_in(cfg, ["containers", m["name"]], definition)}
    else
      {:error, "invalid_manifest"}
    end
  end
  def apply_change(cfg, %{"action" => "state", "name" => n, "running" => r} = c) when map_size(c) == 3 do
    if cfg["containers"][n] && is_boolean(r) && (n != "root" or r) do
      {:ok, put_in(cfg, ["containers", n], %{
        cfg["containers"][n] | "running" => r, "generation" => token()})}
    else
      {:error, "invalid_state"}
    end
  end
  def apply_change(cfg, %{"action" => "privilege", "name" => n, "privileges" => p} = c) when map_size(c) == 3 do
    if cfg["containers"][n] && is_list(p) && Enum.all?(p, &(&1 in @privileges)) &&
       (n == "root" or Enum.all?(p, &(String.starts_with?(&1, "propose:") or &1 in ["inspect:design", "events:read", "events:stream"]))) do
      {:ok, put_in(cfg, ["privileges", n], Enum.uniq(p))}
    else
      {:error, "invalid_privileges"}
    end
  end
  def apply_change(cfg, %{"action" => "access", "from" => f, "to" => t, "allow" => a} = c) when map_size(c) == 4 do
    if name?(f) and name?(t) and cfg["containers"][f] != nil and
      match?(%{"manifest" => %{"kind" => "service"}}, cfg["containers"][t]) and is_boolean(a) do
      entries = Enum.reject(cfg["access"], &(&1 == [f, t]))
      {:ok, Map.put(cfg, "access", if(a, do: [[f, t] | entries], else: entries))}
    else
      {:error, "invalid_access"}
    end
  end
  def apply_change(cfg, %{"action" => "message_access", "from" => f, "to" => t, "allow" => a} = c) when map_size(c) == 4 do
    if name?(f) and name?(t) and cfg["containers"][f] != nil and cfg["containers"][t] != nil and is_boolean(a) do
      entries = Enum.reject(cfg["messages"], &(&1 == [f, t]))
      {:ok, Map.put(cfg, "messages", if(a, do: [[f, t] | entries], else: entries))}
    else
      {:error, "invalid_message_access"}
    end
  end
  def apply_change(cfg, %{"action" => "scheduler", "settings" => nil} = c) when map_size(c) == 2,
    do: {:ok, Map.put(cfg, "scheduler", nil)}
  def apply_change(cfg, %{"action" => "scheduler", "settings" => %{"decider" => d, "targets" => ts, "minutes" => mins} = s} = c)
      when map_size(c) == 2 and map_size(s) == 3 do
    if is_list(ts) and ts != [] and is_integer(mins) and mins > 0 and
       Enum.all?([d | ts], &match?(%{"manifest" => %{"kind" => "task"}}, cfg["containers"][&1])) do
      {:ok, Map.put(cfg, "scheduler", s)}
    else
      {:error, "invalid_schedule"}
    end
  end
  def apply_change(_, _), do: {:error, "invalid_change"}
end

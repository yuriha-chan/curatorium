defmodule Curatorium.Policy do
  @actions ~w(define state privilege access message_access scheduler build instantiate destroy_instance instance_privilege instance_access instance_message_access hooks define_subtype destroy_subtype subtype_privilege)
  @privileges Enum.flat_map(@actions, &["propose:" <> &1, "approve:" <> &1]) ++ ~w(review inspect inspect:design events:read events:stream instantiate destroy_instance discussion:read discussion:comment discussion:amend proposal:merge remote:read remote:import remote:propose)
  def privileges, do: @privileges
  def actions, do: @actions
  def name?(name), do: is_binary(name) and byte_size(name) <= 255 and Regex.match?(~r/\A[a-z][a-z0-9-]*\z/, name)
  def filename?(name), do: is_binary(name) and Regex.match?(~r/\A[a-zA-Z0-9][a-zA-Z0-9._-]*\z/, name)
  def token, do: Base.encode16(:crypto.strong_rand_bytes(16), case: :lower)
  def empty, do: %{"types" => %{}, "subtypes" => %{}, "containers" => %{}, "privileges" => %{}, "access" => [], "messages" => [],
    "instance_access" => [], "instance_messages" => [], "retired" => %{}, "scheduler" => nil, "hooks" => []}

  def address(type, "default"), do: type
  def address(type, instance), do: type <> "/" <> instance
  def target(%{"type" => type, "instance" => instance}) when is_binary(type) and is_binary(instance),
    do: if(name?(type) and name?(instance), do: address(type, instance))
  def target(name) when is_binary(name), do: name
  def target(_), do: nil
  def container(cfg, key) do
    if instance = cfg["containers"][key] do
      definition = Map.merge(cfg["types"][instance["type"]], instance)
      subtype = subtype(cfg, instance["type"], instance["subtype"])
      Map.put(definition, "subtype_definition", subtype)
    end
  end
  def containers(cfg), do: Map.new(cfg["containers"], fn {key, _} -> {key, container(cfg, key)} end)
  def identity(cfg, key) do
    case cfg["containers"][key] do
      nil -> nil
      d -> %{"type" => d["type"], "instance" => d["instance"], "id" => d["generation"], "subtype" => d["subtype"]}
    end
  end
  def subtype(cfg, type, name), do: get_in(cfg, ["subtypes", type, name])
  def security_models(cfg, key) do
    if d = container(cfg, key) do
      [d["manifest"]["security"]] ++
        if(d["subtype_definition"], do: [d["subtype_definition"]["security"]], else: [])
    else
      []
    end
  end

  def service_scopes(manifest), do: Map.get(manifest, "scopes", ["basic"])
  defp scopes?(scopes), do: is_list(scopes) and scopes != [] and Enum.all?(scopes, &name?/1)
  defp scope_list(change), do: Map.get(change, "scope", ["basic"])

  # Missing scope denotes basic at the persisted declaration boundary.
  def normalize_access(cfg) do
    cfg
    |> Map.put_new("subtypes", %{})
    |> Map.update!("access", fn edges ->
      Enum.map(edges, fn
        [from, to] -> [from, to, ["basic"]]
        [from, to, scopes] -> [from, to, Enum.sort(Enum.uniq(scopes))]
      end)
    end)
    |> Map.update!("instance_access", fn rules ->
      Enum.map(rules, &Map.put_new(&1, "scope", ["basic"]))
    end)
  end

  def connection_scopes(cfg, from, to) do
    f = cfg["containers"][from]
    t = cfg["containers"][to]
    if f && t do
      inherited = Enum.flat_map(cfg["access"], fn [a, b, scopes] ->
        if a == f["type"] and b == t["type"], do: scopes, else: []
      end)
      rules = Enum.filter(cfg["instance_access"], fn r ->
        matches?(r["from"], f) and matches?(r["to"], t)
      end)
      allowed = Enum.flat_map(rules, fn r -> if r["allow"], do: r["scope"], else: [] end)
      denied = Enum.flat_map(rules, fn r -> if r["allow"], do: [], else: r["scope"] end)
      Enum.sort(Enum.uniq(inherited ++ allowed) -- Enum.uniq(denied))
    else
      []
    end
  end

  def allowed?(cfg, "access", from, to), do: connection_scopes(cfg, from, to) != []
  def allowed?(cfg, "messages" = field, from, to) do
    f = cfg["containers"][from]
    t = cfg["containers"][to]
    if f && t do
      rules = Enum.filter(cfg["instance_" <> field], fn r ->
        matches?(r["from"], f) and matches?(r["to"], t)
      end)
      not Enum.any?(rules, &(&1["allow"] == false)) and
        (Enum.any?(rules, &(&1["allow"] == true)) or [f["type"], t["type"]] in cfg[field])
    else
      false
    end
  end
  defp matches?(selector, instance), do: selector["type"] == instance["type"] and
    (not Map.has_key?(selector, "subtype") or selector["subtype"] == instance["subtype"]) and
    (selector["instance"] == nil or selector["instance"] == instance["instance"])
  defp selector?(cfg, %{"type" => t} = selector) do
    name?(t) and cfg["types"][t] != nil and
      (map_size(selector) == 1 or (map_size(selector) == 2 and
        ((name?(selector["instance"]) and Map.has_key?(cfg["containers"], address(t, selector["instance"]))) or
         (Map.has_key?(selector, "subtype") and
          (selector["subtype"] == nil or subtype(cfg, t, selector["subtype"]) != nil)))))
  end
  defp selector?(_, _), do: false
  defp specific?(selector), do: Map.has_key?(selector, "instance") or Map.has_key?(selector, "subtype")
  defp delegable?(p), do: p in @privileges and
    (String.starts_with?(p, "propose:") or p in ~w(inspect:design events:read events:stream instantiate destroy_instance discussion:read discussion:comment discussion:amend proposal:merge remote:read remote:import remote:propose))
  defp new_instance(type, instance, running), do: %{"type" => type, "instance" => instance,
    "subtype" => nil, "generation" => token(), "storage" => token(), "running" => running, "allow_privileges" => [], "deny_privileges" => []}
  defp renew_instances(cfg, type) do
    Map.update!(cfg, "containers", fn instances ->
      Map.new(instances, fn {key, d} ->
        {key, if(d["type"] == type, do: Map.put(d, "generation", token()), else: d)}
      end)
    end)
  end
  def active?(cfg, name), do: match?(%{"running" => true}, cfg["containers"][name])
  def privileged?(cfg, name, privilege) do
    if d = cfg["containers"][name] do
      sub = subtype(cfg, d["type"], d["subtype"]) || %{}
      denied = d["deny_privileges"] ++ Map.get(sub, "deny_privileges", [])
      allowed = d["allow_privileges"] ++ Map.get(sub, "allow_privileges", []) ++ Map.get(cfg["privileges"], d["type"], [])
      privilege not in denied and privilege in allowed
    else
      false
    end
  end

  def manifest?(m) when is_map(m) do
    Map.keys(Map.drop(m, ["trace_connections", "protocol", "workspace", "workspace_allocatable", "title", "instantiable", "build", "scopes"])) |> Enum.sort() ==
      Enum.sort(~w(name kind runtime command files security network shared endpoint)) and
      name?(m["name"]) and m["kind"] in ~w(task service) and
      name?(m["runtime"]) and
      is_list(m["command"]) and m["command"] != [] and
      Enum.all?(m["command"], &(is_binary(&1) and &1 != "" and not String.contains?(&1, <<0>>))) and
      is_map(m["files"]) and map_size(m["files"]) > 0 and
      Enum.all?(m["files"], fn {k, v} ->
        filename?(k) and byte_size(k) <= 255 and is_binary(v)
      end) and is_binary(m["security"]) and String.trim(m["security"]) != "" and
      is_boolean(m["network"]) and (not m["network"] or m["kind"] == "service") and
      is_boolean(Map.get(m, "instantiable", false)) and
      (not Map.get(m, "instantiable", false) or (m["endpoint"] == nil and m["name"] not in ~w(root auth dialogue))) and
      (not Map.has_key?(m, "build") or Curatorium.Build.recipe?(m)) and (m["name"] != "http" or m["build"]["network"] != true) and
      is_boolean(m["shared"]) and workspace?(Map.get(m, "workspace", %{})) and
      mounts?(Map.get(m, "workspace_allocatable", %{})) and
      (not Map.has_key?(m, "title") or title?(m["title"])) and
       m["endpoint"] in [nil, "admin", "user", "auth"] and is_boolean(Map.get(m, "trace_connections", true)) and
      (not Map.has_key?(m, "scopes") or (m["kind"] == "service" and scopes?(m["scopes"]) and Enum.uniq(m["scopes"]) == m["scopes"])) and
      (not Map.has_key?(m, "protocol") or (m["kind"] == "service" and is_binary(m["protocol"]) and String.trim(m["protocol"]) != "")) and
      (m["endpoint"] != "admin" or m["name"] == "root") and
      (m["endpoint"] != "user" or (m["name"] == "dialogue" and m["kind"] == "task")) and
      (m["endpoint"] != "auth" or (m["name"] == "auth" and m["kind"] == "service" and not m["shared"] and not m["network"]))
  end
  def manifest?(_), do: false

  def title?(title), do: is_binary(title) and String.valid?(title) and String.trim(title) != "" and not String.contains?(title, <<0>>)

  def workspace?(workspace) when is_map(workspace) do
    Enum.all?(workspace, fn {instance, mounts} ->
      (instance == "*" or name?(instance)) and mounts?(mounts)
    end)
  end
  def workspace?(_), do: false

  def mounts?(mounts) when is_map(mounts) do
    Enum.all?(mounts, fn {path, mode} -> workspace_path?(path) and mode in ~w(ro rw) end) and
      not Enum.any?(Map.keys(mounts), fn path ->
        Enum.any?(Map.keys(mounts), fn other -> path != other and beneath?(path, other) end)
      end)
  end
  def mounts?(_), do: false
  defp workspace_path?(""), do: true
  defp workspace_path?(path) when is_binary(path) do
    String.valid?(path) and not String.contains?(path, <<0>>) and
      Enum.all?(String.split(path, "/"), &(&1 not in ["", ".", ".."]))
  end
  defp workspace_path?(_), do: false

  defp beneath?(root, path), do: root == "" or root == path or String.starts_with?(path, root <> "/")

  defp allocated?(manifest, path, mode) do
    Enum.any?(Map.get(manifest, "workspace_allocatable", %{}), fn {root, allowed} ->
      beneath?(root, path) and (allowed == "rw" or mode == "ro")
    end)
  end

  defp workspace_manifest(manifest, sub) do
    if sub && Map.has_key?(sub, "workspace_allocatable") do
      envelope = Map.filter(sub["workspace_allocatable"], fn {path, mode} -> allocated?(manifest, path, mode) end)
      Map.put(manifest, "workspace_allocatable", envelope)
    else
      manifest
    end
  end

  defp static_workspace(m, instance) do
    rules = Map.get(m, "workspace", %{})
    Map.get(rules, instance, Map.get(rules, "*", %{}))
  end

  def workspace_mounts(d) do
    manifest = workspace_manifest(d["manifest"], d["subtype_definition"])
    static = static_workspace(manifest, d["instance"])
    selected = Map.get(d, "workspace_allocation", %{})
    # A definition replacement may narrow the approved directory envelope.
    selected = Map.filter(selected, fn {path, mode} ->
      allocated?(manifest, path, mode) and
        not Enum.any?(static, fn {root, _} -> beneath?(root, path) or beneath?(path, root) end)
    end)
    merged = Map.merge(static, selected)
    if mounts?(merged), do: merged, else: %{}
  end

  def instance_title(d) when is_map(d), do: d["title"] || get_in(d, ["manifest", "title"])
  def instance_title(_), do: nil

  def task_snapshot(cfg, name) do
    case cfg["types"][name] do
      %{"manifest" => %{"kind" => "task"} = manifest} when name != "root" ->
        %{"manifest" => manifest, "running" => active?(cfg, name),
          "privileges" => Enum.sort(Map.get(cfg["privileges"], name, [])),
          "access" => Enum.filter(cfg["access"], fn [from, _, _] -> from == name end) |> Enum.sort(),
          "messages" => Enum.filter(cfg["messages"], fn [from, to] -> from == name or to == name end) |> Enum.sort()}
      _ -> nil
    end
  end

  def restore_task(cfg, name, %{"manifest" => %{"name" => name, "kind" => "task"} = manifest,
        "running" => running, "privileges" => privileges, "access" => access, "messages" => messages}) do
    if task_snapshot(cfg, name) != nil and
       Enum.all?(access, fn [from, _, _] -> from == name end) and
       Enum.all?(messages, fn [from, to] -> from == name or to == name end) do
      cfg = %{cfg | "access" => Enum.reject(cfg["access"], fn [from, _, _] -> from == name end),
        "messages" => Enum.reject(cfg["messages"], fn [from, to] -> from == name or to == name end)}
      changes = [
        %{"action" => "define", "manifest" => manifest},
        %{"action" => "privilege", "name" => name, "privileges" => privileges}
      ] ++ (if cfg["containers"][name], do: [%{"action" => "state", "name" => name, "running" => running}], else: [])
      ++ Enum.map(access, fn [from, to, scopes] ->
        %{"action" => "access", "from" => from, "to" => to, "allow" => true, "scope" => scopes}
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
       Enum.all?(Map.get(Map.get(cfg, "subtypes", %{}), m["name"], %{}), fn {_, d} ->
         Enum.all?(Map.get(d, "workspace_allocatable", %{}), fn {path, mode} -> allocated?(m, path, mode) end)
       end) and
       not Enum.any?(cfg["types"], fn {n, d} ->
         n != m["name"] and m["endpoint"] != nil and d["manifest"]["endpoint"] == m["endpoint"]
       end) and (m["name"] != "root" or (m["kind"] == "task" and m["endpoint"] == "admin" and not m["shared"])) and
       not (m["kind"] == "task" and (Enum.any?(cfg["access"], fn [_, to, _] -> to == m["name"] end) or
         Enum.any?(cfg["instance_access"], &(&1["to"]["type"] == m["name"])))) and
       Enum.all?(cfg["access"], fn [_, to, scopes] -> to != m["name"] or scopes -- service_scopes(m) == [] end) and
       Enum.all?(cfg["instance_access"], fn r -> r["to"]["type"] != m["name"] or r["scope"] -- service_scopes(m) == [] end) and
       (Map.get(m, "instantiable", false) or
         ((cfg["types"][m["name"]] == nil or cfg["containers"][m["name"]] != nil) and
          not Enum.any?(cfg["containers"], fn {_, d} -> d["type"] == m["name"] and d["instance"] != "default" end))) and
       not (m["kind"] != "task" and cfg["scheduler"] != nil and
         (cfg["scheduler"]["decider"] == m["name"] or m["name"] in cfg["scheduler"]["targets"])) do
      type = m["name"]
      cfg = if Map.has_key?(cfg["types"], type) do
        cfg
      else
        put_in(cfg, ["containers", type], new_instance(type, "default", false))
      end
      cfg = put_in(cfg, ["types", type], %{"manifest" => m, "revision" => token()})
      {:ok, renew_instances(cfg, type)}
    else
      {:error, "invalid_manifest"}
    end
  end
  def apply_change(cfg, %{"action" => "define_subtype", "type" => type, "name" => name, "security" => security} = c) do
    m = cfg["types"][type]["manifest"]
    envelope = Map.get(c, "workspace_allocatable")
    if Map.drop(c, ~w(action type name security workspace_allocatable)) == %{} and
       name?(type) and name?(name) and is_map(m) and is_binary(security) and String.trim(security) != "" and
       (not Map.has_key?(c, "workspace_allocatable") or
         (mounts?(envelope) and Enum.all?(envelope, fn {path, mode} -> allocated?(m, path, mode) end))) do
      existing = subtype(cfg, type, name) || %{"allow_privileges" => [], "deny_privileges" => []}
      definition = existing |> Map.delete("workspace_allocatable") |> Map.merge(Map.take(c, ~w(security workspace_allocatable)))
      subtypes = Map.get(cfg, "subtypes", %{})
      next = Map.put(cfg, "subtypes", Map.put(subtypes, type, Map.put(Map.get(subtypes, type, %{}), name, definition)))
      next = update_in(next["containers"], fn instances ->
        Map.new(instances, fn {key, d} ->
          changed = d["type"] == type and d["subtype"] == name and
            workspace_mounts(container(cfg, key)) != workspace_mounts(container(next, key))
          {key, if(changed, do: Map.put(d, "generation", token()), else: d)}
        end)
      end)
      {:ok, next}
    else
      {:error, "invalid_subtype"}
    end
  end
  def apply_change(cfg, %{"action" => "destroy_subtype", "type" => type, "name" => name} = c) when map_size(c) == 3 do
    if subtype(cfg, type, name) != nil and
       not Enum.any?(cfg["containers"], fn {_, d} -> d["type"] == type and d["subtype"] == name end) do
      remaining = Map.delete(cfg["subtypes"][type], name)
      definitions = if remaining == %{}, do: Map.delete(cfg["subtypes"], type), else: Map.put(cfg["subtypes"], type, remaining)
      cfg = Map.put(cfg, "subtypes", definitions)
      cfg = Enum.reduce(~w(instance_access instance_messages), cfg, fn field, acc ->
        Map.update!(acc, field, fn rules -> Enum.reject(rules, fn r ->
          Enum.any?([r["from"], r["to"]], &(&1["type"] == type and &1["subtype"] == name))
        end) end)
      end)
      {:ok, cfg}
    else
      {:error, "subtype_in_use_or_missing"}
    end
  end
  def apply_change(cfg, %{"action" => "subtype_privilege", "type" => type, "name" => name, "allow" => allow, "deny" => deny} = c) when map_size(c) == 5 do
    if subtype(cfg, type, name) != nil and is_list(allow) and is_list(deny) and
       Enum.all?(allow, &delegable?/1) and Enum.all?(deny, &(&1 in @privileges)) do
      {:ok, update_in(cfg, ["subtypes", type, name], &Map.merge(&1,
        %{"allow_privileges" => Enum.uniq(allow), "deny_privileges" => Enum.uniq(deny)}))}
    else
      {:error, "invalid_subtype_privileges"}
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
    if cfg["types"][n] && is_list(p) && Enum.all?(p, &(&1 in @privileges)) &&
       (n == "root" or Enum.all?(p, &delegable?/1)) do
      {:ok, put_in(cfg, ["privileges", n], Enum.uniq(p))}
    else
      {:error, "invalid_privileges"}
    end
  end
  def apply_change(cfg, %{"action" => "access", "from" => f, "to" => t, "allow" => a} = c) do
    scopes = scope_list(c)
    if Map.drop(c, ~w(action from to allow scope)) == %{} and name?(f) and name?(t) and cfg["types"][f] != nil and
       match?(%{"manifest" => %{"kind" => "service"}}, cfg["types"][t]) and is_boolean(a) and
       scopes?(scopes) and (not a or scopes -- service_scopes(cfg["types"][t]["manifest"]) == []) do
      {same, entries} = Enum.split_with(cfg["access"], fn [from, to, _] -> from == f and to == t end)
      current = Enum.flat_map(same, &Enum.at(&1, 2))
      next = Enum.sort(if(a, do: Enum.uniq(current ++ scopes), else: current -- Enum.uniq(scopes)))
      {:ok, Map.put(cfg, "access", if(next == [], do: entries, else: [[f, t, next] | entries]))}
    else
      {:error, "invalid_access"}
    end
  end
  def apply_change(cfg, %{"action" => "message_access", "from" => f, "to" => t, "allow" => a} = c) when map_size(c) == 4 do
    if name?(f) and name?(t) and cfg["types"][f] != nil and cfg["types"][t] != nil and is_boolean(a) do
      entries = Enum.reject(cfg["messages"], &(&1 == [f, t]))
      {:ok, Map.put(cfg, "messages", if(a, do: [[f, t] | entries], else: entries))}
    else
      {:error, "invalid_message_access"}
    end
  end
  def apply_change(cfg, %{"action" => "build", "name" => type} = c) when map_size(c) == 2 do
    if cfg["types"][type]["manifest"]["build"] do
      {:ok, cfg |> put_in(["types", type, "revision"], token()) |> renew_instances(type)}
    else
      {:error, "build_not_defined"}
    end
  end
  def apply_change(cfg, %{"action" => "instantiate", "type" => type, "instance" => instance} = c) do
    m = cfg["types"][type]["manifest"]
    sub = subtype(cfg, type, c["subtype"])
    effective = if is_map(m), do: workspace_manifest(m, sub), else: m
    allocation = Map.get(c, "workspace", %{})
    if Enum.all?(Map.keys(c), &(&1 in ~w(action type instance workspace title subtype))) and
       (c["subtype"] == nil or (name?(c["subtype"]) and sub != nil)) and
       name?(type) and name?(instance) and is_map(m) and m["instantiable"] == true and
       not Map.has_key?(cfg["containers"], address(type, instance)) and
       (not Map.has_key?(c, "title") or title?(c["title"])) and
       mounts?(allocation) and
       Enum.all?(allocation, fn {path, mode} -> allocated?(effective, path, mode) end) and
       Enum.all?(allocation, fn {path, _} ->
         not Enum.any?(static_workspace(m, instance), fn {root, _} -> beneath?(root, path) or beneath?(path, root) end)
       end) do
      d = new_instance(type, instance, true) |> Map.put("subtype", c["subtype"]) |> Map.put("workspace_allocation", allocation)
      d = if c["title"], do: Map.put(d, "title", c["title"]), else: d
      {:ok, put_in(cfg, ["containers", address(type, instance)], d)}
    else
      {:error, "invalid_instance"}
    end
  end
  def apply_change(cfg, %{"action" => "destroy_instance", "name" => key} = c) when map_size(c) == 2 do
    d = cfg["containers"][key]
    if is_map(d) and cfg["types"][d["type"]]["manifest"]["instantiable"] == true and
       key not in cfg["hooks"] and !(cfg["scheduler"] && (cfg["scheduler"]["decider"] == key or key in cfg["scheduler"]["targets"])) do
      cfg = put_in(cfg, ["retired", d["storage"]], d)
      cfg = update_in(cfg["containers"], &Map.delete(&1, key))
      cfg = Enum.reduce(~w(instance_access instance_messages), cfg, fn field, acc ->
        Map.update!(acc, field, fn rules -> Enum.reject(rules, fn rule ->
          Enum.any?([rule["from"], rule["to"]], &(&1["instance"] != nil and matches?(&1, d)))
        end) end)
      end)
      {:ok, cfg}
    else
      {:error, "invalid_instance"}
    end
  end
  def apply_change(cfg, %{"action" => "instance_privilege", "name" => key, "allow" => allow, "deny" => deny} = c) when map_size(c) == 4 do
    d = cfg["containers"][key]
    if d && key != "root" && is_list(allow) && is_list(deny) &&
       Enum.all?(allow, &delegable?/1) && Enum.all?(deny, &(&1 in @privileges)) do
      {:ok, put_in(cfg, ["containers", key], %{d | "allow_privileges" => Enum.uniq(allow), "deny_privileges" => Enum.uniq(deny)})}
    else
      {:error, "invalid_instance_privileges"}
    end
  end
  def apply_change(cfg, %{"action" => "instance_access", "from" => f, "to" => t, "allow" => a} = c) do
    scopes = scope_list(c)
    if Map.drop(c, ~w(action from to allow scope)) == %{} and selector?(cfg, f) and selector?(cfg, t) and
       (specific?(f) or specific?(t)) and a in [true, false, nil] and scopes?(scopes) and
       cfg["types"][t["type"]]["manifest"]["kind"] == "service" and
       (a == nil or scopes -- service_scopes(cfg["types"][t["type"]]["manifest"]) == []) do
      {same, others} = Enum.split_with(cfg["instance_access"], &(&1["from"] == f and &1["to"] == t))
      rules = for allow <- [true, false],
        existing = Enum.flat_map(same, fn r -> if r["allow"] == allow, do: r["scope"], else: [] end),
        next = Enum.sort(Enum.uniq((existing -- Enum.uniq(scopes)) ++ if(a == allow, do: scopes, else: []))),
        next != [],
        do: %{"from" => f, "to" => t, "allow" => allow, "scope" => next}
      {:ok, Map.put(cfg, "instance_access", rules ++ others)}
    else
      {:error, "invalid_instance_access"}
    end
  end
  def apply_change(cfg, %{"action" => "instance_message_access", "from" => f, "to" => t, "allow" => a} = c) when map_size(c) == 4 do
    if selector?(cfg, f) and selector?(cfg, t) and (specific?(f) or specific?(t)) and a in [true, false, nil] do
      rules = Enum.reject(cfg["instance_messages"], &(&1["from"] == f and &1["to"] == t))
      {:ok, Map.put(cfg, "instance_messages", if(a == nil, do: rules, else: [Map.take(c, ~w(from to allow)) | rules]))}
    else
      {:error, "invalid_instance_access"}
    end
  end
  def apply_change(cfg, %{"action" => "scheduler", "settings" => nil} = c) when map_size(c) == 2,
    do: {:ok, Map.put(cfg, "scheduler", nil)}
  def apply_change(cfg, %{"action" => "scheduler", "settings" => %{"decider" => d, "targets" => ts, "minutes" => mins} = s} = c)
      when map_size(c) == 2 and map_size(s) == 3 do
    if is_list(ts) and ts != [] and is_integer(mins) and mins > 0 and
       Enum.all?([d | ts], &match?(%{"manifest" => %{"kind" => "task"}}, container(cfg, &1))) do
      {:ok, Map.put(cfg, "scheduler", s)}
    else
      {:error, "invalid_schedule"}
    end
  end
  def apply_change(cfg, %{"action" => "hooks", "targets" => targets} = c) when map_size(c) == 2 do
    if is_list(targets) and Enum.all?(targets, &match?(%{"manifest" => %{"kind" => "task"}}, container(cfg, &1))) do
      {:ok, Map.put(cfg, "hooks", Enum.sort(Enum.uniq(targets)))}
    else
      {:error, "invalid_hooks"}
    end
  end
  def apply_change(_, _), do: {:error, "invalid_change"}
end

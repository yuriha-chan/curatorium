defmodule Curatorium.Snapshot do
  @moduledoc "Canonical declarative configuration. Instance registrations and execution state are not versioned."
  alias Curatorium.Policy
  @runtime_actions ~w(state build instantiate destroy_instance)
  def operations(changes), do: Enum.filter(changes, &(&1["action"] in @runtime_actions))
  def json(value), do: Jason.encode!(canonical(value))

  defp canonical(v) when is_map(v),
    do: Jason.OrderedObject.new(Enum.map(Enum.sort(v), fn {k, x} -> {k, canonical(x)} end))

  defp canonical(v) when is_list(v), do: Enum.map(v, &canonical/1)
  defp canonical(v), do: v
  defp put(m, path, v), do: Map.put(m, path, json(v))

  defp selector(cfg, s) do
    cond do
      s["instance"] ->
        Enum.join([s["type"], s["instance"], cfg["containers"][Policy.target(s)]["storage"]], "~")

      Map.has_key?(s, "subtype") ->
        s["type"] <> "~" <> (s["subtype"] || "")

      true ->
        s["type"]
    end
  end

  defp instance_key(d), do: Enum.join([d["type"], d["instance"], d["storage"]], "~")

  def files(cfg) do
    types =
      Enum.reduce(cfg["types"], %{}, fn {name, %{"manifest" => m}}, acc ->
        root = "containers/" <> name <> "/"
        acc = put(acc, root <> "manifest.json", Map.drop(m, ~w(files security build)))
        acc = Map.put(acc, root <> "security.md", m["security"])
        acc = Enum.reduce(m["files"], acc, fn {k, v}, a -> Map.put(a, root <> "src/" <> k, v) end)

        if b = m["build"] do
          acc = put(acc, root <> "build.json", Map.take(b, ["network"]))
          acc = Map.put(acc, root <> "Containerfile", b["containerfile"])

          Enum.reduce(b["context"], acc, fn {k, v}, a ->
            Map.put(a, root <> "context/" <> k, v)
          end)
        else
          acc
        end
      end)

    subtypes =
      for {type, definitions} <- cfg["subtypes"],
          {name, d} <- definitions,
          reduce: %{} do
        acc ->
          root = "subtypes/#{type}/#{name}/"
          acc = put(acc, root <> "manifest.json", Map.take(d, ["workspace_allocatable"]))
          Map.put(acc, root <> "security.md", d["security"])
      end

    subtype_privileges =
      for {type, definitions} <- cfg["subtypes"],
          {name, d} <- definitions,
          mode <- ~w(allow deny),
          p <- d[mode <> "_privileges"],
          into: %{},
          do: {"policy/subtype-privileges/#{type}/#{name}/#{mode}/#{p}.json", "true"}

    privileges =
      for {n, ps} <- cfg["privileges"],
          p <- ps,
          into: %{},
          do: {"policy/privileges/#{n}/#{p}.json", "true"}

    access =
      for [a, b, scopes] <- cfg["access"], scope <- scopes, into: %{},
        do: {scope_path("access", a, b, scope), "true"}

    edges =
      for [a, b] <- cfg["messages"], into: %{},
        do: {"policy/messages/#{a}/#{b}.json", "true"}

    ips =
      for {_, d} <- cfg["containers"],
          mode <- ~w(allow deny),
          p <- d[mode <> "_privileges"],
          into: %{},
          do: {"policy/instance-privileges/#{instance_key(d)}/#{mode}/#{p}.json", "true"}

    ia =
      for r <- cfg["instance_access"], scope <- r["scope"], into: %{},
        do: {scope_path("instance_access", selector(cfg, r["from"]), selector(cfg, r["to"]), scope), json(r["allow"])}

    ies =
      for r <- cfg["instance_messages"], into: %{},
        do: {"policy/instance_messages/#{selector(cfg, r["from"])}/#{selector(cfg, r["to"])}.json", json(r["allow"])}

    acc = Enum.reduce([subtypes, subtype_privileges, privileges, access, edges, ips, ia, ies], types, &Map.merge/2)
    acc = if cfg["scheduler"], do: put(acc, "policy/scheduler.json", cfg["scheduler"]), else: acc

    if cfg["hooks"] != [] and cfg["hooks"] != nil,
      do: put(acc, "policy/hooks.json", Enum.sort(cfg["hooks"])),
      else: acc
  end

  # One flag per scope; the basic scope uses the unqualified edge path.
  defp scope_path(field, from, to, "basic"), do: "policy/#{field}/#{from}/#{to}.json"
  defp scope_path(field, from, to, scope), do: "policy/#{field}/#{from}/#{to}/#{scope}.json"

  def normalize(files) do
    true = Curatorium.ConfigGit.valid_files?(files)

    {:ok,
     Map.new(files, fn {p, v} ->
       true = String.valid?(v)
       parts = String.split(p, "/")

       json? =
         case parts do
           ["containers", _, name] when name in ["manifest.json", "build.json"] -> true
           ["subtypes", _, _, "manifest.json"] -> true
           ["policy" | _] -> true
           _ -> false
         end

       {p, if(json?, do: json(Jason.decode!(v)), else: v)}
     end)}
  rescue
    _ -> {:error, "invalid_configuration_files"}
  end

  def merge(base, current, incoming, resolutions \\ %{}) do
    {merged, conflicts} = three_way(base, current, incoming)

    unresolved =
      conflicts
      |> Map.keys()
      |> Enum.reject(&(resolutions[&1] in ~w(local remote)))
      |> Enum.sort()

    if unresolved == [] do
      resolved =
        Enum.reduce(conflicts, merged, fn {path, conflict}, acc ->
          set(acc, path, if(resolutions[path] == "local", do: conflict["local"], else: conflict["remote"]))
        end)

      {:ok, resolved}
    else
      {:error, %{"conflicts" => unresolved}}
    end
  end

  def merge_conflicts(base, current, incoming) do
    {_, conflicts} = three_way(base, current, incoming)
    conflicts
  end

  def merge_resolved(base, current, incoming, merged_files) do
    {merged, conflicts} = three_way(base, current, incoming)

    valid =
      is_map(merged_files) and
        Enum.sort(Map.keys(merged_files)) == Enum.sort(Map.keys(conflicts)) and
        Enum.all?(merged_files, fn {_, content} ->
          content == nil or (is_binary(content) and String.valid?(content))
        end)

    if valid do
      {:ok,
       Enum.reduce(conflicts, merged, fn {path, _}, acc ->
         set(acc, path, merged_files[path])
       end)}
    else
      {:error, "invalid_merged_files"}
    end
  end

  defp three_way(base, current, incoming) do
    keys = Enum.uniq(Map.keys(base) ++ Map.keys(current) ++ Map.keys(incoming))

    Enum.reduce(keys, {%{}, %{}}, fn path, {merged, conflicts} ->
      {b, c, i} = {base[path], current[path], incoming[path]}

      cond do
        c == i or b == i -> {set(merged, path, c), conflicts}
        b == c -> {set(merged, path, i), conflicts}
        true -> {merged, Map.put(conflicts, path, %{"base" => b, "local" => c, "remote" => i})}
      end
    end)
  end

  defp set(acc, k, nil), do: Map.delete(acc, k)
  defp set(acc, k, v), do: Map.put(acc, k, v)

  # Bind deferred operations and instance-level privileges to registration IDs,
  # not to recyclable instance names or execution generations.
  def reservation(before, after_cfg) do
    Map.new(
      for {k, d} <- after_cfg["containers"],
          before["containers"][k]["storage"] != d["storage"],
          do: {k, d["storage"]}
    )
  end

  def bindings(cfg, operations) do
    Map.new(
      for op <- operations,
          k = op["name"],
          is_binary(k),
          op["action"] in ~w(state destroy_instance),
          d = cfg["containers"][k],
          d != nil,
          do: {k, d["storage"]}
    )
  end

  def definitions(files, names), do: Map.take(manifests(files), names)

  defp manifests(files) do
    for {p, v} <- Enum.sort(files),
        ["containers", name, "manifest.json"] <- [String.split(p, "/")],
        into: %{} do
      root = "containers/" <> name <> "/"

      rel = fn prefix ->
        Map.new(
          for {k, x} <- files,
              String.starts_with?(k, root <> prefix),
              do: {String.replace_prefix(k, root <> prefix, ""), x}
        )
      end

      m =
        Jason.decode!(v)
        |> Map.put("files", rel.("src/"))
        |> Map.put("security", files[root <> "security.md"])

      m =
        if b = files[root <> "build.json"],
          do:
            Map.put(
              m,
              "build",
              Jason.decode!(b)
              |> Map.put("containerfile", files[root <> "Containerfile"])
              |> Map.put("context", rel.("context/"))
            ),
          else: m

      true = m["name"] == name and Policy.manifest?(m)
      {name, m}
    end
  end

  defp subtype_definitions(files) do
    for {path, value} <- files,
        ["subtypes", type, name, "manifest.json"] <- [String.split(path, "/")],
        into: %{} do
      definition = Jason.decode!(value)
      true = is_map(definition) and Policy.name?(type) and Policy.name?(name)
      security = files["subtypes/#{type}/#{name}/security.md"]
      true = is_binary(security)
      {{type, name}, Map.put(definition, "security", security)}
    end
  end

  def task_snapshot(files, name, running) do
    m = manifests(files)[name]

    if (name != "root" and m) && m["kind"] == "task" do
      ps =
        for {p, "true"} <- files,
            ["policy", "privileges", ^name, priv] <- [String.split(p, "/")],
            do: flag(priv)

      access =
        for {{^name, to, scope}, true} <- scoped_edges(files, "access"),
            reduce: %{} do
          acc -> Map.update(acc, to, [scope], &[scope | &1])
        end
      access = for {to, scopes} <- access, do: [name, to, Enum.sort(scopes)]

      messages =
        for {p, "true"} <- files,
            ["policy", "messages", from, to] <- [String.split(p, "/")],
            from == name or flag(to) == name,
            do: [from, flag(to)]

      %{
        "manifest" => m,
        "running" => running,
        "privileges" => Enum.sort(ps),
        "access" => Enum.sort(access),
        "messages" => Enum.sort(messages)
      }
    end
  end

  defp instance(cfg, key) do
    [type, name, storage] = String.split(key, "~")
    k = Policy.address(type, name)
    true = cfg["containers"][k]["storage"] == storage and is_binary(storage)
    k
  end

  defp decode_selector(cfg, key) do
    case String.split(key, "~") do
      [type] ->
        %{"type" => type}

      [type, subtype] ->
        %{"type" => type, "subtype" => if(subtype == "", do: nil, else: subtype)}

      [type, name, _] ->
        instance(cfg, key)
        %{"type" => type, "instance" => name}
    end
  end

  defp flag(p), do: String.replace_suffix(p, ".json", "")

  defp apply!(cfg, c) do
    case Policy.apply_change(cfg, c) do
      {:ok, next} -> next
      {:error, reason} -> throw({:error, reason})
    end
  end

  defp install_registrations(cfg, reservations, initial) do
    Enum.reduce(reservations, cfg, fn {k, storage}, acc ->
      if acc["containers"][k] &&
           acc["containers"][k]["storage"] != initial["containers"][k]["storage"] do
        put_in(acc, ["containers", k, "storage"], storage)
      else
        acc
      end
    end)
  end

  defp removed_subtype?(d, definitions) do
    d["subtype"] != nil and not Map.has_key?(definitions, {d["type"], d["subtype"]})
  end

  def transition(cfg, target, ops, reservations, bindings) do
    try do
      true = Enum.all?(bindings, fn {k, id} -> cfg["containers"][k]["storage"] == id end)

      true =
        Enum.all?(reservations, fn {k, id} ->
          current = cfg["containers"][k]["storage"]

          current == nil or current == id or
            (current == bindings[k] and
               Enum.any?(ops, &(&1["action"] == "destroy_instance" and &1["name"] == k)))
        end)

      {:ok, target} = normalize(target)
      ms = manifests(target)
      subtypes = subtype_definitions(target)
      # Removing entire types is not a lifecycle operation. No implicit data deletion.
      true = Enum.all?(Map.keys(cfg["types"]), &Map.has_key?(ms, &1))

      clean = %{
        cfg
        | "privileges" => %{},
          "access" => [],
          "messages" => [],
          "instance_access" => [],
          "instance_messages" => [],
          "scheduler" => nil,
          "hooks" => []
      }

      clean =
        update_in(clean["containers"], fn cs ->
          Map.new(cs, fn {k, d} ->
            {k, %{d | "allow_privileges" => [], "deny_privileges" => []}}
          end)
        end)

      # Explicit envelopes are restored after parent definitions, within their target bounds.
      clean =
        update_in(clean["subtypes"], fn definitions ->
          Map.new(definitions, fn {type, entries} ->
            {type, Map.new(entries, fn {name, d} ->
              d = %{d | "allow_privileges" => [], "deny_privileges" => []}
              d = if ms[type] != cfg["types"][type]["manifest"] and Map.has_key?(d, "workspace_allocatable"),
                do: Map.put(d, "workspace_allocatable", %{}), else: d
              {name, d}
            end)}
          end)
        end)

      # Destruction before definition allows narrowing a type to a singleton.
      {destroy, remaining} =
        Enum.split_with(
          ops,
          &(&1["action"] == "destroy_instance" and cfg["containers"][&1["name"]] != nil and
              (not Enum.any?(ops, fn o ->
                 o["action"] == "instantiate" and
                   Policy.address(o["type"], o["instance"]) == &1["name"]
               end) or
                 removed_subtype?(cfg["containers"][&1["name"]], subtypes)))
        )

      clean = Enum.reduce(destroy, clean, &apply!(&2, &1))

      clean =
        Enum.reduce(cfg["subtypes"], clean, fn {type, entries}, acc ->
          Enum.reduce(entries, acc, fn {name, _}, acc ->
            if Map.has_key?(subtypes, {type, name}),
              do: acc,
              else: apply!(acc, %{"action" => "destroy_subtype", "type" => type, "name" => name})
          end)
        end)

      clean =
        Enum.reduce(ms, clean, fn {n, m}, acc ->
          if cfg["types"][n]["manifest"] == m,
            do: acc,
            else: apply!(acc, %{"action" => "define", "manifest" => m})
        end)

      clean =
        Enum.reduce(subtypes, clean, fn {{type, name}, definition}, acc ->
          if Map.take(acc["subtypes"][type][name] || %{}, ~w(security workspace_allocatable)) == definition,
            do: acc,
            else: apply!(acc, Map.merge(definition, %{"action" => "define_subtype", "type" => type, "name" => name}))
        end)

      clean =
        Enum.reduce(remaining, clean, &apply!(&2, &1)) |> install_registrations(reservations, cfg)

      clean =
        Enum.reduce(Enum.sort(target), clean, fn {path, value}, acc ->
          case String.split(path, "/") do
            ["policy", "privileges", n, p] ->
              true = value == "true"

              apply!(acc, %{
                "action" => "privilege",
                "name" => n,
                "privileges" => [flag(p) | Map.get(acc["privileges"], n, [])]
              })

            ["policy", "messages", a, b] ->
              true = value == "true"
              apply!(acc, %{"action" => "message_access", "from" => a, "to" => flag(b), "allow" => true})

            ["policy", f, a, b] when f in ~w(access instance_access) ->
              apply_scoped!(acc, f, a, flag(b), "basic", value)

            ["policy", f, a, b, scope] when f in ~w(access instance_access) ->
              true = flag(scope) != "basic"
              apply_scoped!(acc, f, a, b, flag(scope), value)

            ["policy", "instance-privileges", key, mode, p] when mode in ~w(allow deny) ->
              true = value == "true"
              k = instance(acc, key)
              d = acc["containers"][k]
              a = d["allow_privileges"]
              b = d["deny_privileges"]

              apply!(acc, %{
                "action" => "instance_privilege",
                "name" => k,
                "allow" => if(mode == "allow", do: [flag(p) | a], else: a),
                "deny" => if(mode == "deny", do: [flag(p) | b], else: b)
              })

            ["policy", "subtype-privileges", type, name, mode, p] when mode in ~w(allow deny) ->
              true = value == "true"
              d = acc["subtypes"][type][name]
              a = d["allow_privileges"]
              b = d["deny_privileges"]

              apply!(acc, %{
                "action" => "subtype_privilege",
                "type" => type,
                "name" => name,
                "allow" => if(mode == "allow", do: [flag(p) | a], else: a),
                "deny" => if(mode == "deny", do: [flag(p) | b], else: b)
              })

            ["policy", "instance_messages", a, b] ->
              allow = Jason.decode!(value)
              true = is_boolean(allow)

              apply!(acc, %{
                "action" => "instance_message_access",
                "from" => decode_selector(acc, a),
                "to" => decode_selector(acc, flag(b)),
                "allow" => allow
              })

            ["policy", "scheduler.json"] ->
              apply!(acc, %{"action" => "scheduler", "settings" => Jason.decode!(value)})

            ["policy", "hooks.json"] ->
              apply!(acc, %{"action" => "hooks", "targets" => Jason.decode!(value)})

            ["subtypes" | _] ->
              acc

            ["containers" | _] ->
              acc

            _ ->
              throw({:error, "unknown_configuration_path"})
          end
        end)

      true = files(clean) == target
      {:ok, clean}
    rescue
      _ -> {:error, "invalid_configuration_snapshot"}
    catch
      {:error, reason} -> {:error, reason}
    end
  end

  defp apply_scoped!(cfg, "access", a, b, scope, value) do
    true = value == "true"
    apply!(cfg, %{"action" => "access", "from" => a, "to" => b, "allow" => true, "scope" => [scope]})
  end
  defp apply_scoped!(cfg, "instance_access", a, b, scope, value) do
    allow = Jason.decode!(value)
    true = is_boolean(allow)
    apply!(cfg, %{"action" => "instance_access", "from" => decode_selector(cfg, a), "to" => decode_selector(cfg, b), "allow" => allow, "scope" => [scope]})
  end

  # Derive differences from the two immutable trees, never persist a second
  # representation of the candidate's configuration delta.
  def changes(before, after_cfg, ops), do: diff(files(before), files(after_cfg), ops)

  defp policy_flags(files, field) do
    for {path, "true"} <- files,
        ["policy", ^field, n, p] <- [String.split(path, "/")],
        reduce: %{} do
      acc -> Map.update(acc, n, [flag(p)], &[flag(p) | &1])
    end
  end

  defp instance_flags(files) do
    for {path, "true"} <- files,
        ["policy", "instance-privileges", key, mode, p] <- [String.split(path, "/")],
        reduce: %{} do
      acc -> Map.update(acc, {key, mode}, [flag(p)], &[flag(p) | &1])
    end
  end

  defp subtype_flags(files) do
    for {path, "true"} <- files,
        ["policy", "subtype-privileges", type, name, mode, p] <- [String.split(path, "/")],
        reduce: %{} do
      acc -> Map.update(acc, {{type, name}, mode}, [flag(p)], &[flag(p) | &1])
    end
  end

  defp rule_edges(files, field) do
    for {path, v} <- files,
        ["policy", ^field, a, b] <- [String.split(path, "/")],
        into: %{},
        do: {{a, flag(b)}, Jason.decode!(v)}
  end

  defp scoped_edges(files, field) do
    Enum.reduce(files, %{}, fn {path, value}, acc ->
      case String.split(path, "/") do
        ["policy", ^field, a, b] -> Map.put(acc, {a, flag(b), "basic"}, Jason.decode!(value))
        ["policy", ^field, a, b, scope] -> Map.put(acc, {a, b, flag(scope)}, Jason.decode!(value))
        _ -> acc
      end
    end)
  end

  defp scoped_diff(base, target, field, ops) do
    old = scoped_edges(base, field)
    new = scoped_edges(target, field)
    individual = field == "instance_access"
    groups =
      for key = {a, b, scope} <- Enum.uniq(Map.keys(old) ++ Map.keys(new)), old[key] != new[key],
          allow <- [if(individual, do: new[key], else: Map.has_key?(new, key))],
          cleanup <- [individual and not Map.has_key?(new, key) and (destroyed?(a, ops) or destroyed?(b, ops))],
          reduce: %{} do
        acc -> Map.update(acc, {a, b, allow, cleanup}, [scope], &[scope | &1])
      end
    for {{a, b, allow, cleanup}, scopes} <- groups do
      result = %{"action" => field, "from" => if(individual, do: display_selector(a), else: a),
        "to" => if(individual, do: display_selector(b), else: b), "allow" => allow,
        "scope" => Enum.sort(scopes)}
      if individual, do: Map.put(result, "implicit_cleanup", cleanup), else: result
    end
  end

  defp display_selector(key) do
    case String.split(key, "~") do
      [type] ->
        %{"type" => type}

      [type, subtype] ->
        %{"type" => type, "subtype" => if(subtype == "", do: nil, else: subtype)}

      [type, instance, storage] ->
        %{"type" => type, "instance" => instance, "registration" => storage}
    end
  end

  defp destroyed?(key, ops) do
    case String.split(key, "~") do
      [type, name, _] ->
        Enum.any?(
          ops,
          &(&1["action"] == "destroy_instance" and &1["name"] == Policy.address(type, name))
        )

      _ ->
        false
    end
  end

  def diff(base, target, ops) do
    old_manifests = manifests(base)
    new_manifests = manifests(target)

    defs =
      for {n, m} <- new_manifests,
          old_manifests[n] != m,
          do: %{"action" => "define", "manifest" => m}

    old_subtypes = subtype_definitions(base)
    new_subtypes = subtype_definitions(target)

    subtype_defs =
      for {{type, name} = key, definition} <- new_subtypes,
          old_subtypes[key] != definition,
          do: Map.merge(definition, %{"action" => "define_subtype", "type" => type, "name" => name})

    subtype_destroy =
      for {type, name} <- Map.keys(old_subtypes) -- Map.keys(new_subtypes),
          do: %{"action" => "destroy_subtype", "type" => type, "name" => name}

    old_sps = subtype_flags(base)
    new_sps = subtype_flags(target)

    subtype_ps =
      for {type, name} = key <- Map.keys(new_subtypes),
          old_a = Enum.sort(old_sps[{key, "allow"}] || []),
          old_b = Enum.sort(old_sps[{key, "deny"}] || []),
          a = Enum.sort(new_sps[{key, "allow"}] || []),
          b = Enum.sort(new_sps[{key, "deny"}] || []),
          {old_a, old_b} != {a, b},
          do: %{
            "action" => "subtype_privilege", "type" => type, "name" => name,
            "allow" => a, "deny" => b,
            "added_allow" => a -- old_a, "removed_allow" => old_a -- a,
            "added_deny" => b -- old_b, "removed_deny" => old_b -- b
          }

    old_ps = policy_flags(base, "privileges")
    new_ps = policy_flags(target, "privileges")

    ps =
      for n <- Enum.uniq(Map.keys(old_ps) ++ Map.keys(new_ps)),
          old = Enum.sort(old_ps[n] || []),
          new = Enum.sort(new_ps[n] || []),
          old != new,
          do: %{
            "action" => "privilege",
            "name" => n,
            "privileges" => new,
            "added" => new -- old,
            "removed" => old -- new
          }

    edges =
      scoped_diff(base, target, "access", ops) ++
      Enum.flat_map([{"messages", "message_access"}], fn {field, action} ->
        old = rule_edges(base, field)
        new = rule_edges(target, field)

        for {allow, pairs} <- [
              {true, Map.keys(new) -- Map.keys(old)},
              {false, Map.keys(old) -- Map.keys(new)}
            ],
            {from, to} <- pairs,
            do: %{"action" => action, "from" => from, "to" => to, "allow" => allow}
      end)

    old_ips = instance_flags(base)
    new_ips = instance_flags(target)

    ip =
      for key <- Enum.uniq(Enum.map(Map.keys(old_ips) ++ Map.keys(new_ips), &elem(&1, 0))),
          old_a = Enum.sort(old_ips[{key, "allow"}] || []),
          old_b = Enum.sort(old_ips[{key, "deny"}] || []),
          a = Enum.sort(new_ips[{key, "allow"}] || []),
          b = Enum.sort(new_ips[{key, "deny"}] || []),
          {old_a, old_b} != {a, b},
          [type, name, storage] = String.split(key, "~") do
        %{
          "action" => "instance_privilege",
          "name" => Policy.address(type, name),
          "registration" => storage,
          "allow" => a,
          "deny" => b,
          "added_allow" => a -- old_a,
          "removed_allow" => old_a -- a,
          "added_deny" => b -- old_b,
          "removed_deny" => old_b -- b,
          "implicit_cleanup" => a == [] and b == [] and destroyed?(key, ops)
        }
      end

    ie =
      scoped_diff(base, target, "instance_access", ops) ++
      Enum.flat_map(
        [{"instance_messages", "instance_message_access"}],
        fn {field, action} ->
          old = rule_edges(base, field)
          new = rule_edges(target, field)

          for key = {a, b} <- Enum.uniq(Map.keys(old) ++ Map.keys(new)), old[key] != new[key] do
            %{
              "action" => action,
              "from" => display_selector(a),
              "to" => display_selector(b),
              "allow" => new[key],
              "implicit_cleanup" =>
                not Map.has_key?(new, key) and (destroyed?(a, ops) or destroyed?(b, ops))
            }
          end
        end
      )

    scheduler =
      if base["policy/scheduler.json"] != target["policy/scheduler.json"],
        do: [
          %{
            "action" => "scheduler",
            "settings" =>
              if(target["policy/scheduler.json"],
                do: Jason.decode!(target["policy/scheduler.json"])
              )
          }
        ],
        else: []

    hooks =
      if base["policy/hooks.json"] != target["policy/hooks.json"],
        do: [
          %{
            "action" => "hooks",
            "targets" =>
              if(target["policy/hooks.json"],
                do: Jason.decode!(target["policy/hooks.json"]),
                else: []
              )
          }
        ],
        else: []

    Enum.sort_by(defs ++ subtype_defs ++ subtype_destroy ++ subtype_ps ++ ps ++ edges ++ ip ++ ie ++ scheduler ++ hooks, &json/1) ++ ops
  end
end

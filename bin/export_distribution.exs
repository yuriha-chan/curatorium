# mix run --no-start bin/export_distribution.exs -- BOOTSTRAP.json distribution.git
alias Curatorium.{Policy, Snapshot, ConfigGit}

{bootstrap, destination, branch, title} =
  case System.argv() do
    ["--", bootstrap, destination] ->
      {bootstrap, destination, "approved", "Distribution configuration"}

    ["--", bootstrap, destination, "develop", source] ->
      true = ConfigGit.oid?(source)
      {bootstrap, destination, "develop", "Distribution configuration from Curatorium " <> source}
  end

input = bootstrap |> File.read!() |> Jason.decode!()

cfg =
  Enum.reduce(input["manifests"], Policy.empty(), fn manifest, acc ->
    {:ok, next} = Policy.apply_change(acc, %{"action" => "define", "manifest" => manifest})
    next
  end)

cfg =
  if cfg["types"]["root"] do
    {:ok, next} =
      Policy.apply_change(cfg, %{
        "action" => "privilege",
        "name" => "root",
        "privileges" => Policy.privileges()
      })

    next
  else
    cfg
  end

cfg =
  Enum.reduce(input["changes"], cfg, fn change, acc ->
    true =
      change["action"] in ~w(define_subtype privilege access message_access scheduler hooks instantiate destroy_instance)

    {:ok, next} = Policy.apply_change(acc, change)
    next
  end)

repo = ConfigGit.open(Path.expand(destination))

ref = fn branch ->
  case System.cmd("git", [
         "--git-dir=" <> repo,
         "rev-parse",
         "--verify",
         "--quiet",
         "refs/heads/" <> branch
       ]) do
    {hash, 0} -> String.trim(hash)
    {_, 1} -> nil
    _ -> raise "distribution branch lookup failed"
  end
end

approved = ref.("approved")
previous = ref.(branch)

parents =
  if branch == "approved" do
    List.wrap(approved)
  else
    true = ConfigGit.oid?(approved)

    if previous do
      base = ConfigGit.merge_base(repo, approved, previous)

      cond do
        base == approved -> [previous]
        base == previous -> [approved]
        true -> [previous, approved]
      end
    else
      [approved]
    end
  end

files = Snapshot.files(cfg)

head =
  case parents do
    [parent] ->
      if ConfigGit.read(repo, parent) == files,
        do: parent,
        else: ConfigGit.commit(repo, files, parents, title)

    _ ->
      ConfigGit.commit(repo, files, parents, title)
  end

if branch == "approved" do
  ConfigGit.publish(repo, head)
else
  {_, 0} =
    System.cmd("git", ["--git-dir=" <> repo, "update-ref", "refs/heads/develop", head])
end

IO.puts(head)

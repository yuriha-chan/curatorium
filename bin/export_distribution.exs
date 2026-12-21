# mix run --no-start bin/export_distribution.exs -- BOOTSTRAP.json distribution.git
alias Curatorium.{Policy, Snapshot, ConfigGit}
["--", bootstrap, destination] = System.argv()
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
    true = change["action"] in ~w(privilege access message_access scheduler hooks instantiate destroy_instance)
    {:ok, next} = Policy.apply_change(acc, change)
    next
  end)

repo = ConfigGit.open(Path.expand(destination))

parents =
  case System.cmd("git", ["--git-dir=" <> repo, "rev-parse", "--verify", "refs/heads/approved"],
         stderr_to_stdout: true
       ) do
    {hash, 0} -> [String.trim(hash)]
    _ -> []
  end

head = ConfigGit.commit(repo, Snapshot.files(cfg), parents, "Distribution configuration")
ConfigGit.publish(repo, head)
IO.puts(head)

defmodule Curatorium.ConfigGit do
  @moduledoc "Private Git object store. Never checks out or executes repository content."
  alias Curatorium.Policy

  def open(path) do
    File.mkdir_p!(path)
    File.chmod!(path, 0o700)
    if not File.exists?(Path.join(path, "HEAD")), do: run!(path, ["init", "--bare", "--quiet"])
    path
  end

  defp run(repo, args, env \\ []) do
    System.cmd(
      "git",
      [
        "--git-dir=" <> repo,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "protocol.allow=never",
        "-c",
        "transfer.fsckObjects=true" | args
      ],
      env: [
        {"GIT_CONFIG_NOSYSTEM", "1"},
        {"GIT_CONFIG_GLOBAL", "/dev/null"},
        {"GIT_AUTHOR_NAME", "Curatorium"},
        {"GIT_AUTHOR_EMAIL", "configuration@curatorium.local"},
        {"GIT_COMMITTER_NAME", "Curatorium"},
        {"GIT_COMMITTER_EMAIL", "configuration@curatorium.local"} | env
      ],
      stderr_to_stdout: true
    )
  end

  defp run!(repo, args, env \\ []) do
    case run(repo, args, env) do
      {out, 0} -> out
      _ -> raise "configuration Git operation failed"
    end
  end

  def oid?(id), do: is_binary(id) and Regex.match?(~r/\A[0-9a-f]{40}\z/, id)

  def commit(repo, files, parents, title) do
    dir = Path.join(repo, "prepare-" <> Policy.token())
    File.mkdir!(dir)
    env = [{"GIT_INDEX_FILE", Path.join(dir, "index")}]

    try do
      run!(repo, ["read-tree", "--empty"], env)

      for {path, content} <- Enum.sort(files) do
        true = safe_path?(path)
        file = Path.join(dir, "blob")
        File.write!(file, content)
        oid = run!(repo, ["hash-object", "-w", "--no-filters", file]) |> String.trim()
        run!(repo, ["update-index", "--add", "--cacheinfo", "100644," <> oid <> "," <> path], env)
      end

      tree = run!(repo, ["write-tree"], env) |> String.trim()
      true = Enum.all?(parents, &oid?/1)

      id =
        run!(
          repo,
          ["commit-tree", tree] ++
            Enum.flat_map(Enum.uniq(parents), &["-p", &1]) ++
            ["-m", title <> "\n\n" <> Policy.token()]
        )
        |> String.trim()

      run!(repo, ["update-ref", "refs/curatorium/candidates/" <> id, id])
      id
    after
      File.rm_rf!(dir)
    end
  end

  def publish(repo, id) do
    true = oid?(id)
    run!(repo, ["update-ref", "refs/heads/approved", id])
    run!(repo, ["symbolic-ref", "HEAD", "refs/heads/approved"])
    :ok
  end

  def parents(repo, id) do
    true = oid?(id)
    [_ | parents] = run!(repo, ["rev-list", "--parents", "-n", "1", id]) |> String.split()
    parents
  end

  def merge_base(repo, a, b) do
    true = oid?(a) and oid?(b)

    case run(repo, ["merge-base", a, b]) do
      {out, 0} -> String.trim(out)
      {_, 1} -> nil
      _ -> raise "configuration merge base failed"
    end
  end

  def read(_, nil), do: %{}

  def read(repo, id) do
    true = oid?(id)

    run!(repo, ["ls-tree", "-rz", "--full-tree", id])
    |> :binary.split(<<0>>, [:global])
    |> Enum.reject(&(&1 == ""))
    |> Map.new(fn line ->
      [metadata, path] = :binary.split(line, "\t")
      ["100644", "blob", oid] = String.split(metadata)
      true = safe_path?(path) and oid?(oid)
      {path, run!(repo, ["cat-file", "blob", oid])}
    end)
  end

  def valid_files?(files) do
    keys = Map.keys(files)

    Enum.all?(keys, fn k ->
      safe_path?(k) and
        not Enum.any?(
          Path.split(k) |> Enum.drop(-1) |> Enum.scan(&Path.join(&2, &1)),
          &Map.has_key?(files, &1)
        )
    end)
  end

  defp safe_path?(path),
    do:
      Enum.all?(String.split(path, "/"), fn part ->
        Regex.match?(~r/\A[A-Za-z0-9_.:~-]+\z/, part) and part not in [".", ".."] and
          String.downcase(part) != ".git"
      end)

  def merge_bundle(repo, approved, remote) do
    true = oid?(approved) and oid?(remote)
    dir = Path.join(repo, "merge-" <> Policy.token())
    temporary = Path.join(dir, "repo")
    File.mkdir!(dir)

    try do
      temporary_repository!(temporary, repo)
      run!(temporary, ["update-ref", "refs/heads/approved", approved])
      run!(temporary, ["update-ref", "refs/heads/distribution", remote])
      bundle = Path.join(dir, "merge.bundle")
      run!(temporary, ["bundle", "create", bundle, "refs/heads/approved", "refs/heads/distribution"])
      File.read!(bundle)
    after
      File.rm_rf!(dir)
    end
  end

  def merge_files(repo, bundle, approved, remote, merge) do
    true = oid?(approved) and oid?(remote) and oid?(merge) and is_binary(bundle)
    dir = Path.join(repo, "merge-" <> Policy.token())
    temporary = Path.join(dir, "repo")
    path = Path.join(dir, "merge.bundle")
    File.mkdir!(dir)

    try do
      temporary_repository!(temporary, repo)
      File.write!(path, bundle, [:exclusive])
      true = advertised?(temporary, path, merge)
      run!(temporary, ["bundle", "unbundle", path])
      true = run!(temporary, ["cat-file", "-t", merge]) == "commit\n"
      true = parents(temporary, merge) == [approved, remote]
      {:ok, read(temporary, merge)}
    after
      File.rm_rf!(dir)
    end
  rescue
    _error in [MatchError, RuntimeError, File.Error] -> {:error, "invalid_merge_bundle"}
  end

  defp temporary_repository!(path, repo) do
    File.mkdir!(path)
    run!(path, ["init", "--bare", "--quiet"])
    File.mkdir_p!(Path.join([path, "objects", "info"]))
    File.write!(Path.join([path, "objects", "info", "alternates"]), Path.join(Path.expand(repo), "objects") <> "\n")
  end

  defp advertised?(repo, bundle, id) do
    run!(repo, ["bundle", "list-heads", bundle])
    |> String.split("\n", trim: true)
    |> Enum.any?(fn line ->
      case String.split(line, " ", parts: 2) do
        [^id, _] -> true
        _ -> false
      end
    end)
  end

  def import(repo, bundle, id) do
    true = oid?(id)
    dir = Path.join(repo, "import-" <> Policy.token())

    try do
      File.write!(dir, bundle, [:exclusive])
      run!(repo, ["bundle", "unbundle", dir])
      run!(repo, ["cat-file", "-e", id <> "^{commit}"])
      files = read(repo, id)
      {:ok, _} = Curatorium.Snapshot.normalize(files)
      run!(repo, ["update-ref", "refs/curatorium/imports/" <> id, id])
      :ok
    after
      File.rm(dir)
    end
  rescue
    _ -> {:error, "invalid_remote_bundle"}
  end
end

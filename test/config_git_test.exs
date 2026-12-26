defmodule Curatorium.ConfigGitTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Core, ConfigGit, Policy, Snapshot, Store}

  defp apply!(cfg, change) do
    {:ok, next} = Policy.apply_change(cfg, change)
    next
  end

  defp define(cfg, n, kind, instantiable \\ false) do
    m = %{
      "name" => n,
      "kind" => kind,
      "runtime" => "python",
      "command" => ["python3"],
      "files" => %{"main.py" => "pass"},
      "security" => "isolation",
      "network" => false,
      "shared" => false,
      "endpoint" => if(n == "root", do: "admin"),
      "instantiable" => instantiable
    }

    cfg
    |> apply!(%{"action" => "define", "manifest" => m})
    |> apply!(%{"action" => "state", "name" => n, "running" => true})
  end

  defp rpc(s, name, request) do
    {:reply, r, next} =
      Core.handle_call(
        {:rpc, {name, s.cfg["containers"][name]["generation"]}, request},
        self(),
        s
      )

    {r, next}
  end

  defp source(cfg, files) do
    manifest = cfg["types"]["database"]["manifest"] |> Map.put("files", files)
    apply!(cfg, %{"action" => "define", "manifest" => manifest})
  end

  defp conflict_state do
    db = Store.open(":memory:")

    base =
      Policy.empty()
      |> define("root", "task")
      |> define("database", "service")
      |> define("worker", "task")
      |> source(%{"main.py" => "base"})
      |> apply!(%{"action" => "privilege", "name" => "root", "privileges" => Policy.privileges()})
      |> apply!(%{"action" => "privilege", "name" => "worker", "privileges" => ["remote:read", "inspect:design", "remote:propose", "propose:define"]})

    Store.query(db, "INSERT INTO config VALUES(1,0,?)", [Jason.encode!(base)])
    s0 = Curatorium.TestConfig.state(db, base, 0)
    local = source(base, %{"main.py" => "local", "local_only.py" => "local"})
    local_head = ConfigGit.commit(s0.repo, Snapshot.files(local), [s0.head], "Local")
    Store.query(db, "UPDATE config SET document=? WHERE id=1", [Jason.encode!(local)])
    Store.query(db, "UPDATE config_head SET commit_hash=? WHERE id=1", [local_head])
    s = %{s0 | cfg: local, head: local_head}
    remote = source(base, %{"main.py" => "remote", "remote_only.py" => "remote"})
    remote_head = ConfigGit.commit(s.repo, Snapshot.files(remote), [s0.head], "Remote")

    assert {%{"ok" => true}, ^s} =
             rpc(s, "root", %{
               "op" => "remote_register",
               "name" => "developer",
               "url" => "https://example.com/config.git",
               "ref" => "refs/heads/approved"
             })

    Store.query(db, "UPDATE remotes SET commit_hash=? WHERE name='developer'", [remote_head])
    %{db: db, s: s, remote_head: remote_head, path: "containers/database/src/main.py"}
  end

  test "autonomous registrations stay out of Git, cleanup of granted registrations is committed" do
    db = Store.open(":memory:")

    cfg =
      Policy.empty()
      |> define("root", "task")
      |> define("worker", "task", true)
      |> define("shell", "service", true)
      |> apply!(%{"action" => "privilege", "name" => "root", "privileges" => Policy.privileges()})
      |> apply!(%{
        "action" => "privilege",
        "name" => "worker",
        "privileges" => ~w(instantiate destroy_instance)
      })

    Store.query(db, "INSERT INTO config VALUES(1,0,?)", [Jason.encode!(cfg)])
    s = Curatorium.TestConfig.state(db, cfg, 0)

    assert {%{"ok" => _}, s1} =
             rpc(s, "worker", %{"op" => "instantiate", "type" => "shell", "instance" => "a"})

    assert s1.head == s.head

    assert {%{"ok" => _}, s2} =
             rpc(s1, "root", %{
               "op" => "apply_changes",
               "expected_epoch" => 1,
               "changes" => [
                 %{
                   "action" => "instance_privilege",
                   "name" => "shell/a",
                   "allow" => ["events:read"],
                   "deny" => []
                 }
               ]
             })

    assert s2.head != s1.head
    storage = s2.cfg["containers"]["shell/a"]["storage"]

    assert Map.has_key?(
             ConfigGit.read(s2.repo, s2.head),
             "policy/instance-privileges/shell~a~#{storage}/allow/events:read.json"
           )

    assert {%{"ok" => _}, s3} =
             rpc(s2, "worker", %{"op" => "destroy_instance", "name" => "shell/a"})

    assert s3.head != s2.head
    assert ConfigGit.read(s3.repo, s3.head) == ConfigGit.read(s.repo, s.head)

    assert {%{"ok" => _}, s4} =
             rpc(s3, "worker", %{"op" => "instantiate", "type" => "shell", "instance" => "a"})

    refute Policy.privileged?(s4.cfg, "shell/a", "events:read")

    refute match?(
             {:ok, _},
             Snapshot.transition(s4.cfg, ConfigGit.read(s2.repo, s2.head), [], %{}, %{})
           )

    Exqlite.Sqlite3.close(db)
  end

  test "reusing a registration name does not authorize a grant to its replacement" do
    cfg =
      Policy.empty()
      |> define("worker", "task", true)
      |> define("shell", "service", true)
      |> apply!(%{
        "action" => "instance_privilege",
        "name" => "worker",
        "allow" => ["events:read"],
        "deny" => []
      })
      |> apply!(%{
        "action" => "instance_access",
        "from" => %{"type" => "worker", "instance" => "default"},
        "to" => %{"type" => "shell"},
        "allow" => true
      })

    destroy = %{"action" => "destroy_instance", "name" => "worker"}
    instantiate = %{"action" => "instantiate", "type" => "worker", "instance" => "default"}

    next =
      cfg
      |> apply!(destroy)
      |> apply!(instantiate)
      |> apply!(%{
        "action" => "instance_privilege",
        "name" => "worker",
        "allow" => ["events:read"],
        "deny" => []
      })
      |> apply!(%{
        "action" => "instance_access",
        "from" => %{"type" => "worker", "instance" => "default"},
        "to" => %{"type" => "shell"},
        "allow" => true
      })

    changes = Snapshot.changes(cfg, next, [destroy, instantiate])

    assert Enum.any?(
             changes,
             &(&1["action"] == "instance_privilege" and &1["added_allow"] == ["events:read"] and
                 &1["implicit_cleanup"] != true)
           )

    assert Enum.any?(changes, &(&1["action"] == "instance_access" and &1["allow"] == true))
  end

  test "partial distribution bundle imports, proposes and integrates actual remote ancestry" do
    db = Store.open(":memory:")

    cfg =
      Policy.empty()
      |> define("root", "task")
      |> apply!(%{"action" => "privilege", "name" => "root", "privileges" => Policy.privileges()})

    Store.query(db, "INSERT INTO config VALUES(1,0,?)", [Jason.encode!(cfg)])
    s = Curatorium.TestConfig.state(db, cfg, 0)
    remote = ConfigGit.open(Path.join(System.tmp_dir!(), "curatorium-remote-" <> Policy.token()))
    on_exit(fn -> File.rm_rf!(remote) end)
    distributed = Policy.empty() |> define("database", "service")
    id = ConfigGit.commit(remote, Snapshot.files(distributed), [], "Database")
    ConfigGit.publish(remote, id)
    bundle = Path.join(remote, "test.bundle")

    assert {_, 0} =
             System.cmd("git", [
               "--git-dir=" <> remote,
               "bundle",
               "create",
               bundle,
               "refs/heads/approved"
             ])

    assert :ok = ConfigGit.import(s.repo, File.read!(bundle), id)

    assert {%{"ok" => true}, ^s} =
             rpc(s, "root", %{
               "op" => "remote_register",
               "name" => "developer",
               "url" => "https://example.com/config.git",
               "ref" => "refs/heads/approved"
             })

    Store.query(db, "UPDATE remotes SET commit_hash=? WHERE name='developer'", [id])

    assert {%{"ok" => thread}, ^s} =
             rpc(s, "root", %{"op" => "remote_propose", "name" => "developer"})

    assert {%{"ok" => %{"commit" => candidate, "changes" => [%{"action" => "define"}]}}, ^s} =
             rpc(s, "root", %{"op" => "proposal", "id" => thread})

    assert ConfigGit.parents(s.repo, candidate) == [s.head, id]

    assert {%{"ok" => true}, ^s} =
             rpc(s, "root", %{
               "op" => "record_review",
               "id" => thread,
               "commit" => candidate,
               "epoch" => 0,
               "review" => "review"
             })

    digest = Base.encode16(:crypto.hash(:sha256, "review"), case: :lower)

    assert {%{"ok" => _}, next} =
             rpc(s, "root", %{
               "op" => "decide",
               "id" => thread,
               "commit" => candidate,
               "epoch" => 0,
               "expected_epoch" => 0,
               "approve" => true,
               "review_digest" => digest
             })

    assert next.head == candidate
    assert next.cfg["types"]["database"]["manifest"]["runtime"] == "python"
    refute next.cfg["containers"]["database"]["running"]
    # Publisher update merges with the same local repository, not a replacement.
    updated =
      put_in(distributed, ["types", "database", "manifest", "files", "main.py"], "print(1)")

    id2 = ConfigGit.commit(remote, Snapshot.files(updated), [id], "Database update")
    ConfigGit.publish(remote, id2)
    File.rm!(bundle)

    assert {_, 0} =
             System.cmd("git", [
               "--git-dir=" <> remote,
               "bundle",
               "create",
               bundle,
               "refs/heads/approved"
             ])

    assert :ok = ConfigGit.import(next.repo, File.read!(bundle), id2)
    assert ConfigGit.merge_base(next.repo, next.head, id2) == id
    Exqlite.Sqlite3.close(db)
  end

  defp git(args, allow_failure \\ false) do
    {out, code} =
      System.cmd("git", ["-c", "core.hooksPath=/dev/null" | args],
        env: [
          {"GIT_CONFIG_NOSYSTEM", "1"},
          {"GIT_CONFIG_GLOBAL", "/dev/null"},
          {"GIT_TERMINAL_PROMPT", "0"},
          {"GIT_AUTHOR_NAME", "Curatorium"},
          {"GIT_AUTHOR_EMAIL", "configuration@curatorium.local"},
          {"GIT_COMMITTER_NAME", "Curatorium"},
          {"GIT_COMMITTER_EMAIL", "configuration@curatorium.local"}
        ],
        stderr_to_stdout: true
      )

    if code != 0 and not allow_failure, do: raise("git failed: " <> out)
    {out, code}
  end

  defp git!(args) do
    {out, 0} = git(args)
    out
  end

  defp merged_bundle!(prepared, edits) do
    dir = Path.join(System.tmp_dir!(), "curatorium-merge-" <> Policy.token())
    File.mkdir!(dir)
    on_exit(fn -> File.rm_rf!(dir) end)
    source = Path.join(dir, "prepared.bundle")
    checkout = Path.join(dir, "work")
    File.write!(source, Base.decode64!(prepared["bundle"]))
    git!(["clone", "--quiet", "--branch", "approved", "--", source, checkout])
    git!(["-C", checkout, "branch", "--no-track", "distribution", "refs/remotes/origin/distribution"])
    git!(["-C", checkout, "remote", "remove", "origin"])
    git!(["-C", checkout, "checkout", "--quiet", "-b", "integration"])
    git(["-C", checkout, "merge", "--no-ff", "--no-commit", "--allow-unrelated-histories", "distribution"], true)

    for {path, content} <- Enum.sort(edits) do
      target = Path.join(checkout, path)
      File.mkdir_p!(Path.dirname(target))
      if content == nil, do: File.rm!(target), else: File.write!(target, content)
    end

    git!(["-C", checkout, "add", "--all"])
    git!(["-C", checkout, "commit", "--quiet", "-m", "Integrate distribution"])
    merge = String.trim(git!(["-C", checkout, "rev-parse", "HEAD"]))
    bundle = Path.join(dir, "integrated.bundle")

    git!([
      "-C",
      checkout,
      "bundle",
      "create",
      bundle,
      "HEAD",
      "^" <> prepared["approved_head"],
      "^" <> prepared["remote_commit"]
    ])

    {merge, Base.encode64(File.read!(bundle))}
  end

  defp merge_request(name, prepared, merge_commit, merge_bundle) do
    %{
      "op" => "remote_propose",
      "name" => name,
      "approved_head" => prepared["approved_head"],
      "remote_commit" => prepared["remote_commit"],
      "merge_commit" => merge_commit,
      "merge_bundle" => merge_bundle
    }
  end

  test "remote merge prepare exports a merge bundle and an integrated commit becomes a pending candidate" do
    %{db: db, s: s, remote_head: remote_head, path: path} = conflict_state()

    assert {%{"ok" => prepared}, ^s} =
             rpc(s, "worker", %{"op" => "remote_merge_prepare", "name" => "developer"})

    assert prepared["approved_head"] == s.head
    assert prepared["remote_commit"] == remote_head

    edited_content = "localとremote"

    {merge_commit, merge_bundle} =
      merged_bundle!(prepared, %{path => edited_content, "containers/worker/src/main.py" => "integrated"})

    assert {%{"ok" => thread}, ^s} =
             rpc(s, "worker", merge_request("developer", prepared, merge_commit, merge_bundle))

    assert {%{"ok" => proposal}, ^s} = rpc(s, "root", %{"op" => "proposal", "id" => thread})
    assert proposal["actor"] == "worker"
    assert proposal["status"] == "pending"
    refute proposal["stale"]
    assert proposal["review_required"]
    candidate = proposal["commit"]
    assert candidate != merge_commit
    assert ConfigGit.parents(s.repo, candidate) == [s.head, remote_head]
    files = ConfigGit.read(s.repo, candidate)
    assert files[path] == edited_content
    assert files["containers/worker/src/main.py"] == "integrated"
    assert files["containers/database/src/local_only.py"] == "local"
    assert files["containers/database/src/remote_only.py"] == "remote"

    assert {%{"error" => %{"conflicts" => [^path]}}, ^s} =
             rpc(s, "root", %{"op" => "remote_propose", "name" => "developer"})

    assert {%{"ok" => resolved_thread}, ^s} =
             rpc(s, "root", %{
               "op" => "remote_propose",
               "name" => "developer",
               "resolutions" => %{path => "remote"}
             })

    assert {%{"ok" => resolved}, ^s} = rpc(s, "root", %{"op" => "proposal", "id" => resolved_thread})
    assert ConfigGit.read(s.repo, resolved["commit"])[path] == "remote"

    Exqlite.Sqlite3.close(db)
  end

  test "remote merge proposal keeps prepare parentage when only the remote advances" do
    %{db: db, s: s, remote_head: remote_head, path: path} = conflict_state()

    assert {%{"ok" => prepared}, ^s} =
             rpc(s, "root", %{"op" => "remote_merge_prepare", "name" => "developer"})

    remote_advanced = ConfigGit.commit(s.repo, Snapshot.files(s.cfg), [remote_head], "Remote moved")
    Store.query(db, "UPDATE remotes SET commit_hash=? WHERE name='developer'", [remote_advanced])

    {merge_commit, merge_bundle} = merged_bundle!(prepared, %{path => "merged"})

    assert {%{"ok" => thread}, ^s} =
             rpc(s, "root", merge_request("developer", prepared, merge_commit, merge_bundle))

    assert {%{"ok" => proposal}, ^s} = rpc(s, "root", %{"op" => "proposal", "id" => thread})
    assert proposal["status"] == "pending"
    refute proposal["stale"]
    assert proposal["base"] == s.head
    candidate = proposal["commit"]
    assert ConfigGit.parents(s.repo, candidate) == [s.head, remote_head]
    assert ConfigGit.read(s.repo, candidate)[path] == "merged"

    assert {%{"ok" => true}, ^s} =
             rpc(s, "root", %{"op" => "record_review", "id" => thread, "commit" => candidate, "epoch" => 0, "review" => "review"})

    digest = Base.encode16(:crypto.hash(:sha256, "review"), case: :lower)

    assert {%{"ok" => _}, approved} =
             rpc(s, "root", %{"op" => "decide", "id" => thread, "commit" => candidate, "expected_epoch" => 0,
               "approve" => true, "review_digest" => digest})

    assert approved.head == candidate
    Exqlite.Sqlite3.close(db)
  end

  test "remote merge candidate requires reintegration when the approved head advances" do
    %{db: db, s: s, remote_head: remote_head, path: path} = conflict_state()

    assert {%{"ok" => prepared}, ^s} =
             rpc(s, "root", %{"op" => "remote_merge_prepare", "name" => "developer"})

    cache = %{
      "name" => "cache", "kind" => "service", "runtime" => "python", "command" => ["python3"],
      "files" => %{"main.py" => "cache"}, "security" => "isolation", "network" => false,
      "shared" => false, "endpoint" => nil, "instantiable" => false
    }

    advanced = apply!(s.cfg, %{"action" => "define", "manifest" => cache})
    moved = ConfigGit.commit(s.repo, Snapshot.files(advanced), [s.head], "Head moved")
    s = %{s | head: moved, cfg: advanced, epoch: 1}
    remote_advanced = ConfigGit.commit(s.repo, Snapshot.files(s.cfg), [remote_head], "Remote moved")
    Store.query(db, "UPDATE remotes SET commit_hash=? WHERE name='developer'", [remote_advanced])

    {merge_commit, merge_bundle} = merged_bundle!(prepared, %{path => "merged"})

    assert {%{"ok" => thread}, ^s} =
             rpc(s, "root", merge_request("developer", prepared, merge_commit, merge_bundle))

    assert {%{"ok" => proposal}, ^s} = rpc(s, "root", %{"op" => "proposal", "id" => thread})
    assert proposal["status"] == "pending"
    assert proposal["stale"]
    assert proposal["base"] == prepared["approved_head"]
    candidate = proposal["commit"]
    assert ConfigGit.parents(s.repo, candidate) == [prepared["approved_head"], remote_head]
    candidate_files = ConfigGit.read(s.repo, candidate)
    assert candidate_files[path] == "merged"
    refute Map.has_key?(candidate_files, "containers/cache/manifest.json")

    assert {%{"ok" => ^thread}, ^s} =
             rpc(s, "root", %{"op" => "merge_proposal", "id" => thread, "commit" => candidate, "resolutions" => %{}})

    assert {%{"ok" => merged}, ^s} = rpc(s, "root", %{"op" => "proposal", "id" => thread})
    refute merged["stale"]
    assert merged["base"] == moved
    assert ConfigGit.parents(s.repo, merged["commit"]) == [moved, candidate]
    merged_files = ConfigGit.read(s.repo, merged["commit"])
    assert merged_files[path] == "merged"
    assert Map.has_key?(merged_files, "containers/cache/manifest.json")

    Exqlite.Sqlite3.close(db)
  end
end

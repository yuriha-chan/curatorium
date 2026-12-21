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
end

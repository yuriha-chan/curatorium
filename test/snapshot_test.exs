defmodule Curatorium.SnapshotTest do
  use ExUnit.Case, async: true
  alias Curatorium.{Policy, Snapshot}

  defp apply!(cfg, change) do
    {:ok, next} = Policy.apply_change(cfg, change)
    next
  end

  defp config do
    apply!(Policy.empty(), %{
      "action" => "define",
      "manifest" => %{
        "name" => "worker", "kind" => "service", "runtime" => "python",
        "command" => ["python3"], "files" => %{"main.py" => "pass"},
        "security" => "isolation", "network" => false, "shared" => false,
        "endpoint" => nil, "instantiable" => true
      }
    })
  end

  defp define_subtype(cfg, name, extra \\ %{}) do
    apply!(cfg, Map.merge(%{
      "action" => "define_subtype", "type" => "worker", "name" => name,
      "security" => "Additional isolation contract"
    }, extra))
  end

  test "subtype models, workspace inheritance and privileges round trip independently" do
    cfg = config()
    next =
      cfg
      |> define_subtype("inherited")
      |> define_subtype("closed", %{"workspace_allocatable" => %{}})
      |> apply!(%{
        "action" => "subtype_privilege", "type" => "worker", "name" => "closed",
        "allow" => ["events:read"], "deny" => ["instantiate"]
      })

    files = Snapshot.files(next)
    assert files["subtypes/worker/inherited/manifest.json"] == "{}"
    assert files["subtypes/worker/closed/manifest.json"] == ~s({"workspace_allocatable":{}})
    assert files["subtypes/worker/closed/security.md"] == "Additional isolation contract"
    assert files["policy/subtype-privileges/worker/closed/allow/events:read.json"] == "true"
    assert files["policy/subtype-privileges/worker/closed/deny/instantiate.json"] == "true"
    assert {:ok, restored} = Snapshot.transition(cfg, files, [], %{}, %{})
    assert restored["subtypes"] == next["subtypes"]
    assert Snapshot.files(restored) == files

    changes = Snapshot.changes(cfg, next, [])
    assert Enum.count(changes, &(&1["action"] == "define_subtype")) == 2
    assert Enum.any?(changes, &(&1["action"] == "subtype_privilege" and
      &1["added_allow"] == ["events:read"] and &1["added_deny"] == ["instantiate"]))

    revoked = apply!(next, %{
      "action" => "subtype_privilege", "type" => "worker", "name" => "closed",
      "allow" => [], "deny" => []
    })
    assert [%{"action" => "subtype_privilege", "removed_allow" => ["events:read"],
      "removed_deny" => ["instantiate"]}] = Snapshot.changes(next, revoked, [])
  end

  test "ACL trees distinguish whole types, direct membership, subtypes and registrations" do
    cfg = config() |> define_subtype("restricted")
    next =
      cfg
      |> apply!(%{
        "action" => "instantiate", "type" => "worker", "instance" => "a",
        "subtype" => "restricted"
      })
      |> apply!(%{
        "action" => "instance_access", "from" => %{"type" => "worker"},
        "to" => %{"type" => "worker", "subtype" => nil}, "allow" => true
      })
      |> apply!(%{
        "action" => "instance_access", "from" => %{"type" => "worker", "subtype" => "restricted"},
        "to" => %{"type" => "worker", "instance" => "a"}, "allow" => false
      })
      |> apply!(%{
        "action" => "instance_message_access", "from" => %{"type" => "worker", "subtype" => nil},
        "to" => %{"type" => "worker", "subtype" => "restricted"}, "allow" => false
      })

    files = Snapshot.files(next)
    registration = next["containers"]["worker/a"]["storage"]
    assert files["policy/instance_access/worker/worker~.json"] == "true"
    assert files["policy/instance_access/worker~restricted/worker~a~#{registration}.json"] == "false"
    assert files["policy/instance_messages/worker~/worker~restricted.json"] == "false"
    assert {:ok, restored} = Snapshot.transition(next, files, [], %{}, %{})
    assert Snapshot.files(restored) == files
    assert restored["containers"]["worker/a"]["subtype"] == "restricted"

    changes = Snapshot.changes(cfg, next, [])
    assert Enum.any?(changes, &(&1["from"] == %{"type" => "worker"} and
      &1["to"] == %{"type" => "worker", "subtype" => nil}))
    assert Enum.any?(changes, &(&1["from"] == %{"type" => "worker", "subtype" => "restricted"} and
      &1["to"] == %{"type" => "worker", "instance" => "a", "registration" => registration}))
    assert Enum.any?(changes, &(&1["action"] == "instance_message_access" and
      &1["from"] == %{"type" => "worker", "subtype" => nil} and
      &1["to"] == %{"type" => "worker", "subtype" => "restricted"}))
  end

  test "restoring a removed subtype does not discard its registered members" do
    cfg = config()
    member =
      cfg
      |> define_subtype("restricted")
      |> apply!(%{
        "action" => "instantiate", "type" => "worker", "instance" => "a",
        "subtype" => "restricted"
      })

    target = Snapshot.files(cfg)
    assert {:error, "subtype_in_use_or_missing"} = Snapshot.transition(member, target, [], %{}, %{})
    destroy = %{"action" => "destroy_instance", "name" => "worker/a"}
    assert {:ok, restored} = Snapshot.transition(member, target, [destroy], %{}, %{})
    assert Snapshot.files(restored) == target
    assert [%{"action" => "destroy_subtype", "type" => "worker", "name" => "restricted"},
      ^destroy] = Snapshot.changes(member, restored, [destroy])
  end

  test "membership replacement can remove a subtype without rebinding registration ACLs" do
    cfg =
      config()
      |> define_subtype("restricted")
      |> apply!(%{
        "action" => "instantiate", "type" => "worker", "instance" => "a",
        "subtype" => "restricted"
      })
      |> apply!(%{
        "action" => "instance_message_access", "from" => %{"type" => "worker", "instance" => "a"},
        "to" => %{"type" => "worker"}, "allow" => true
      })

    destroy = %{"action" => "destroy_instance", "name" => "worker/a"}
    instantiate = %{"action" => "instantiate", "type" => "worker", "instance" => "a"}
    target =
      cfg
      |> apply!(destroy)
      |> apply!(%{"action" => "destroy_subtype", "type" => "worker", "name" => "restricted"})
      |> apply!(instantiate)

    reservations = Snapshot.reservation(cfg, target)
    bindings = Snapshot.bindings(cfg, [destroy, instantiate])
    assert {:ok, restored} = Snapshot.transition(cfg, Snapshot.files(target), [destroy, instantiate], reservations, bindings)
    assert restored["containers"]["worker/a"]["subtype"] == nil
    assert restored["containers"]["worker/a"]["storage"] == reservations["worker/a"]
    assert restored["instance_messages"] == []
  end

  test "no-op snapshots preserve subtype member generations and allocated mounts" do
    cfg = config()
    manifest = Map.put(cfg["types"]["worker"]["manifest"], "workspace_allocatable", %{"project" => "rw"})
    cfg =
      cfg
      |> apply!(%{"action" => "define", "manifest" => manifest})
      |> define_subtype("restricted", %{"workspace_allocatable" => %{"project" => "ro"}})
      |> apply!(%{
        "action" => "instantiate", "type" => "worker", "instance" => "member",
        "subtype" => "restricted", "workspace" => %{"project/work" => "ro"}
      })

    assert Policy.workspace_mounts(Policy.container(cfg, "worker/member")) == %{"project/work" => "ro"}
    assert {:ok, restored} = Snapshot.transition(cfg, Snapshot.files(cfg), [], %{}, %{})
    assert restored["containers"] == cfg["containers"]
    assert Policy.workspace_mounts(Policy.container(restored, "worker/member")) == %{"project/work" => "ro"}
    assert Snapshot.changes(cfg, restored, []) == []
  end

  test "parent and subtype workspace narrowing restores under the target parent bounds" do
    cfg = config()
    manifest = Map.put(cfg["types"]["worker"]["manifest"], "workspace_allocatable", %{"project" => "rw"})
    cfg =
      cfg
      |> apply!(%{"action" => "define", "manifest" => manifest})
      |> define_subtype("restricted", %{"workspace_allocatable" => %{"project" => "rw"}})

    assert {:ok, unchanged} = Snapshot.transition(cfg, Snapshot.files(cfg), [], %{}, %{})
    assert unchanged["containers"]["worker"]["generation"] == cfg["containers"]["worker"]["generation"]

    target =
      cfg
      |> define_subtype("restricted", %{"workspace_allocatable" => %{"project" => "ro"}})
      |> apply!(%{"action" => "define", "manifest" => Map.put(manifest, "workspace_allocatable", %{"project" => "ro"})})

    assert {:ok, restored} = Snapshot.transition(cfg, Snapshot.files(target), [], %{}, %{})
    assert Snapshot.files(restored) == Snapshot.files(target)
  end

  test "subtype manifests normalize JSON without treating their models as JSON" do
    cfg = config() |> define_subtype("restricted", %{"workspace_allocatable" => %{}})
    files = Snapshot.files(cfg)
    noncanonical = Map.put(files, "subtypes/worker/restricted/manifest.json", "{\n  \"workspace_allocatable\": {}\n}")
    assert {:ok, ^files} = Snapshot.normalize(noncanonical)
    malformed = Map.delete(files, "subtypes/worker/restricted/security.md")
    assert {:error, "invalid_configuration_snapshot"} = Snapshot.transition(cfg, malformed, [], %{}, %{})
  end
end

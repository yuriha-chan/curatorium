defmodule Curatorium.WorkspaceMountTest do
  use ExUnit.Case, async: true
  alias Curatorium.Policy

  test "workspace paths are selected by logical instance, not caller input" do
    rules = %{"workspace" => %{"workspace" => "rw", "attachment" => "ro"}, "context" => %{"context" => "rw"}}
    assert Policy.workspace?(rules)
    assert Policy.workspace_mounts(%{"manifest" => %{"workspace" => rules}, "instance" => "workspace"}) == rules["workspace"]
    assert Policy.workspace_mounts(%{"manifest" => %{"workspace" => rules}, "instance" => "context"}) == rules["context"]
    refute Policy.workspace?(%{"workspace" => %{"../private" => "ro"}})
    refute Policy.workspace?(%{"workspace" => %{"context" => "ro", "context/x" => "rw"}})
  end
end

defmodule Curatorium.PodmanTest do
  use ExUnit.Case, async: true
  alias Curatorium.Podman

  test "discover the native Libpod API rather than the Docker compatibility API" do
    reply = %{"ApiVersion" => "1.41", "Components" => [
      %{"Name" => "Podman Engine", "Details" => %{"APIVersion" => "4.9.3"}},
      %{"Name" => "Conmon", "Version" => "2.1.10"}
    ]}
    assert {:ok, "4.9.3"} = Podman.api_version(reply)
    assert {:error, _} = Podman.api_version(%{"ApiVersion" => "1.41"})
    assert {:error, _} = Podman.api_version(%{"Components" => [
      %{"Name" => "Podman Engine", "Details" => %{"APIVersion" => "../info"}}
    ]})
  end
end

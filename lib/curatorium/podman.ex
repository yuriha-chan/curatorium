defmodule Curatorium.Podman do
  def call(socket, method, path, body \\ nil) do
    args = ["--disable", "--silent", "--show-error", "--noproxy", "*", "--max-time", "15", "--unix-socket", socket,
      "--request", method, "--write-out", "\n%{http_code}", "http://localhost/libpod" <> path]
    args = if body, do: args ++ ["--header", "Content-Type: application/json", "--data-binary", Jason.encode!(body)], else: args
    case System.cmd("curl", args, stderr_to_stdout: true) do
      {output, 0} ->
        {body, code} = String.split_at(output, -4)
        case Integer.parse(String.trim(code)) do
          {n, ""} ->
            value = case Jason.decode(body) do
              {:ok, v} -> v
              _ -> nil
            end
            {:ok, n, value}
          _ -> {:error, "invalid_podman_response"}
        end
      _ -> {:error, "podman_unavailable"}
    end
  end

  def rootless?(socket) do
    case call(socket, "GET", "/info") do
      {:ok, 200, %{"host" => %{"security" => %{"rootless" => true}}}} -> true
      _ -> false
    end
  end

  def inspect_container(socket, name), do: call(socket, "GET", "/containers/" <> name <> "/json")

  def remove(socket, name) do
    case call(socket, "DELETE", "/containers/" <> name <> "?force=true&v=true") do
      {:ok, code, _} when code in [200, 204, 404] -> :ok
      _ -> {:error, "podman_remove_failed"}
    end
  end

  def start(socket, name) do
    case call(socket, "POST", "/containers/" <> name <> "/start") do
      {:ok, code, _} when code in [200, 204, 304] -> :ok
      _ -> {:error, "podman_start_failed"}
    end
  end

  def create(socket, name, instance, generation, manifest, mounts) do
    with {:ok, 200, %{"Id" => id}} <- call(socket, "GET", "/images/" <> manifest["image"] <> "/json"),
         true <- id in [manifest["image"], String.replace_prefix(manifest["image"], "sha256:", "")] do
      spec = %{
        "name" => name, "image" => manifest["image"],
        "entrypoint" => [hd(manifest["command"])], "command" => tl(manifest["command"]), "user" => "0:0",
        "env" => %{"CURATORIUM_SOCKET" => "/curatorium/ipc/s", "HOME" => "/data", "PYTHONDONTWRITEBYTECODE" => "1"},
        "labels" => %{"curatorium.instance" => instance, "curatorium.generation" => generation},
        "privileged" => false, "cap_drop" => ["ALL"], "no_new_privileges" => true,
        "env_host" => false, "httpproxy" => false, "seccomp_policy" => "default",
        "read_only_filesystem" => true, "read_write_tmpfs" => true,
        "image_volume_mode" => "ignore", "publish_image_ports" => false,
        "netns" => if(manifest["network"], do: %{"nsmode" => "slirp4netns", "value" => "allow_host_loopback=false"}, else: %{"nsmode" => "none"}),
        "pidns" => %{"nsmode" => "private"}, "ipcns" => %{"nsmode" => "private"},
        "utsns" => %{"nsmode" => "private"}, "userns" => %{"nsmode" => "host"},
        "mounts" => mounts,
        "resource_limits" => %{"memory" => %{"limit" => 536_870_912}, "cpu" => %{"quota" => 100_000, "period" => 100_000}, "pids" => %{"limit" => 128}}
      }
      case call(socket, "POST", "/containers/create", spec) do
        {:ok, 201, _} -> :ok
        _ -> {:error, "podman_create_failed"}
      end
    else
      _ -> {:error, "immutable_image_not_available"}
    end
  end
end

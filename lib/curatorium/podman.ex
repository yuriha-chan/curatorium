defmodule Curatorium.Podman do
  def connect(socket) do
    with {:ok, 200, document} <- request(socket, "GET", "/version", nil),
         {:ok, version} <- api_version(document) do
      connection = %{socket: socket, version: version}
      case call(connection, "GET", "/info") do
        {:ok, 200, %{"host" => %{"security" => %{"rootless" => true}}}} ->
          {:ok, connection}
        {:ok, 200, %{"host" => %{"security" => %{"rootless" => false}}}} ->
          {:error, "Podman reports rootless=false"}
        {:ok, 200, _} -> {:error, "Podman info lacks a valid rootless flag"}
        {:ok, status, _} -> {:error, "Podman info returned HTTP #{status} (API #{version})"}
        {:error, reason} -> {:error, "Podman info: #{reason}"}
      end
    else
      {:ok, status, _} -> {:error, "Podman version returned HTTP #{status}"}
      {:error, reason} -> {:error, "Podman version: #{reason}"}
    end
  end

  def api_version(%{"Components" => components}) when is_list(components) do
    case Enum.find(components, &match?(%{"Name" => "Podman Engine"}, &1)) do
      %{"Details" => %{"APIVersion" => version}} when is_binary(version) ->
        if Regex.match?(~r/\A[0-9]+\.[0-9]+\.[0-9]+\z/, version),
          do: {:ok, version}, else: {:error, "invalid Libpod API version"}
      _ -> {:error, "missing Libpod API version"}
    end
  end
  def api_version(_), do: {:error, "missing Libpod API version"}

  def call(%{socket: socket, version: version}, method, path, body \\ nil) do
    request(socket, method, "/v" <> version <> "/libpod" <> path, body)
  end

  defp request(socket, method, path, body) do
    args = ["--disable", "--silent", "--show-error", "--noproxy", "*", "--max-time", "15", "--unix-socket", socket,
      "--request", method, "--write-out", "\n%{http_code}", "http://localhost" <> path]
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
      {_, 28} -> {:error, "podman_request_timeout"}
      {_, status} -> {:error, "podman_unavailable (curl exit #{status})"}
    end
  end

  def inspect_container(connection, name), do: call(connection, "GET", "/containers/" <> name <> "/json")

  def remove(connection, name) do
    case call(connection, "DELETE", "/containers/" <> name <> "?force=true&v=true") do
      {:ok, code, _} when code in [200, 204, 404] -> :ok
      {:error, _} = error -> error
      _ -> {:error, "podman_remove_failed"}
    end
  end

  def start(connection, name) do
    case call(connection, "POST", "/containers/" <> name <> "/start") do
      {:ok, code, _} when code in [200, 204, 304] -> :ok
      {:error, _} = error -> error
      _ -> {:error, "podman_start_failed"}
    end
  end

  def verify_image(connection, image) do
    with {:ok, 200, %{"Id" => id}} <- call(connection, "GET", "/images/" <> image <> "/json"),
         true <- id in [image, String.replace_prefix(image, "sha256:", "")] do
      :ok
    else
      {:error, _} = error -> error
      _ -> {:error, "immutable_image_not_available"}
    end
  end

  def create(connection, name, instance, generation, manifest, mounts, proxy) do
    spec = container_spec(name, instance, generation, manifest, mounts, proxy)
    case call(connection, "POST", "/containers/create", spec) do
      {:ok, 201, _} -> :ok
      {:error, _} = error -> error
      _ -> {:error, "podman_create_failed"}
    end
  end

  def container_spec(name, instance, generation, manifest, mounts, proxy) do
      env = %{"CURATORIUM_SOCKET" => "/curatorium/ipc/s", "HOME" => "/data", "PYTHONDONTWRITEBYTECODE" => "1"}
      env = if proxy, do: Map.merge(env, Map.new(~w(http_proxy https_proxy HTTP_PROXY HTTPS_PROXY),
        &{&1, "http://127.0.0.1:3128"})), else: env
      %{
        "name" => name, "image" => manifest["image"],
        "entrypoint" => if(proxy, do: ["/curatorium/proxy-entry"], else: [hd(manifest["command"])]),
        "command" => if(proxy, do: manifest["command"], else: tl(manifest["command"])), "user" => "0:0",
        "env" => env,
        "labels" => %{"curatorium.instance" => instance, "curatorium.generation" => generation,
          "curatorium.http-proxy" => to_string(proxy)},
        "privileged" => false, "cap_drop" => ["ALL"], "no_new_privileges" => true,
        "env_host" => false, "httpproxy" => false, "seccomp_policy" => "default",
        "read_only_filesystem" => true, "read_write_tmpfs" => true,
        "image_volume_mode" => "ignore", "publish_image_ports" => false,
        "netns" => if(manifest["network"], do: %{"nsmode" => "slirp4netns", "value" => "allow_host_loopback=false"}, else: %{"nsmode" => "none"}),
        "pidns" => %{"nsmode" => "private"}, "ipcns" => %{"nsmode" => "private"},
        "utsns" => %{"nsmode" => "private"}, "userns" => %{"nsmode" => "host"},
        "mounts" => mounts
      }
  end
end

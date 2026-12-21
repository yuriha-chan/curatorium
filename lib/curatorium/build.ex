defmodule Curatorium.Build do
  alias Curatorium.{Gateway, Podman, Runtime}

  def recipe?(%{"runtime" => image, "build" => %{"containerfile" => source, "context" => context, "network" => network} = recipe}) do
    map_size(recipe) == 3 and is_binary(source) and is_map(context) and is_boolean(network) and
      Enum.all?(context, fn {path, content} -> safe_path?(path) and is_binary(content) end) and
      match?({:ok, _}, containerfile(source, image, network))
  end
  def recipe?(_), do: false

  defp safe_path?(path) when is_binary(path) do
    Enum.all?(String.split(path, "/"), fn part ->
      part not in [".", ".."] and String.downcase(part) != ".git" and Regex.match?(~r/\A[a-zA-Z0-9._-]+\z/, part)
    end)
  end
  defp safe_path?(_), do: false

  def containerfile(source, image, network) do
    case compile(source, image, network) do
      {:ok, text, _} -> {:ok, text}
      error -> error
    end
  end

  # Only normalized instructions reach the builder. Stage selectors are
  # resolved against completed local stages, never an external image.
  defp compile(source, image, network) do
    with false <- String.contains?(source, [<<0>>, "\r", "<<"]),
         lines <- String.replace(source, ~r/\\[ \t]*\n/, " ") |> String.split("\n") |> Enum.map(&String.trim/1)
           |> Enum.reject(&(&1 == "" or String.starts_with?(&1, "#"))),
         {:ok, state} <- Enum.reduce_while(lines, {:ok, %{lines: [], bases: [], stages: [], current: nil}}, fn line, {:ok, state} ->
           case compile_line(line, image, network, state) do
             {:ok, next} -> {:cont, {:ok, next}}
             _ -> {:halt, {:error, "unsupported_build_instruction"}}
           end
         end),
         true <- state.bases != [] do
      {:ok, Enum.join(Enum.reverse(state.lines), "\n") <> "\n", Enum.uniq(state.bases)}
    else
      _ -> {:error, "invalid_containerfile"}
    end
  end

  defp compile_line(line, image, network, state) do
    case String.split(line, ~r/\s+/, parts: 2) do
      [op, value] ->
        case String.upcase(op) do
          "FROM" ->
            case String.split(value, ~r/\s+/, trim: true) do
              [base] -> add_stage(base, nil, image, state)
              [base, keyword, name] ->
                if String.upcase(keyword) == "AS" and Regex.match?(~r/\A[a-z][a-z0-9_-]*\z/, name),
                  do: add_stage(base, name, image, state), else: :error
              _ -> :error
            end
          op ->
            if state.bases != [] do
              case instruction(op <> " " <> value, network, state.stages) do
                {:ok, text} -> {:ok, %{state | lines: [text | state.lines]}}
                _ -> :error
              end
            else
              :error
            end
        end
      _ -> :error
    end
  end

  defp add_stage(base, name, image, state) do
    stages = if state.current, do: [state.current | state.stages], else: state.stages
    if Curatorium.Policy.name?(base) and
       (state.bases != [] or base == image) and (name == nil or name not in stages) do
      text = "FROM " <> base <> if(name, do: " AS " <> name, else: "")
      {:ok, %{state | bases: [base | state.bases], stages: stages, current: name, lines: [text | state.lines]}}
    else
      :error
    end
  end

  defp instruction(line, network, stages) do
    case String.split(line, ~r/\s+/, parts: 2) do
      ["RUN", command] ->
        args = if String.starts_with?(command, "[") do
          case Jason.decode(command) do
            {:ok, xs} when is_list(xs) -> xs
            _ -> []
          end
        else
          if String.starts_with?(command, "--"), do: [], else: ["/bin/sh", "-c", command]
        end
        if args != [] and Enum.all?(args, &(is_binary(&1) and not String.contains?(&1, [<<0>>, "\n", "\r"]))) do
          args = if network, do: ["/curatorium/proxy-entry" | args], else: args
          {:ok, "RUN " <> Jason.encode!(args)}
        else
          :error
        end
      ["COPY", value] ->
        {stage, value} = if String.starts_with?(value, "--from=") do
          case String.split(value, ~r/\s+/, parts: 2) do
            ["--from=" <> stage, rest] -> {stage, rest}
            _ -> {"", ""}
          end
        else
          {nil, value}
        end
        args = if String.starts_with?(value, "[") do
          case Jason.decode(value) do
            {:ok, xs} when is_list(xs) -> xs
            _ -> []
          end
        else
          String.split(value, ~r/\s+/, trim: true)
        end
        source? = fn path ->
          if is_binary(path) do
            if stage do
              path == "/" or safe_path?(String.trim(path, "/"))
            else
              path == "." or safe_path?(String.trim_trailing(path, "/"))
            end
          else
            false
          end
        end
        if (stage == nil or stage in stages) and length(args) >= 2 and
           Enum.all?(Enum.drop(args, -1), source?) and
           is_binary(List.last(args)) and Regex.match?(~r/\A[\/a-zA-Z0-9_.-]+\z/, List.last(args)) and
           not String.starts_with?(List.last(args), "--") do
          prefix = if stage, do: "COPY --from=" <> stage <> " ", else: "COPY "
          {:ok, prefix <> Jason.encode!(args)}
        else
          :error
        end
      [op, value] when op in ~w(WORKDIR ENV ARG LABEL USER CMD ENTRYPOINT EXPOSE STOPSIGNAL) ->
        if String.ends_with?(value, "\\"), do: :error, else: {:ok, op <> " " <> value}
      _ -> :error
    end
  end

  def run(type, revision, manifest, runtimes) do
    recipe = manifest["build"]
    dir = Runtime.private_dir(Path.join([Runtime.data_dir(), "build", revision]))
    ipc = Runtime.private_dir(Path.join(Runtime.run_dir(), revision))
    context = Runtime.private_dir(Path.join(dir, "context"))
    try do
      with {:ok, connection} <- Podman.connect(Runtime.socket_path()),
           {:ok, source, bases} <- compile(recipe["containerfile"], manifest["runtime"], recipe["network"]),
           {:ok, source, bases} <- resolve_bases(source, bases, runtimes),
           :ok <- verify_bases(connection, bases) do
        for {path, content} <- recipe["context"] do
          file = Path.join(context, path)
          File.mkdir_p!(Path.dirname(file))
          File.write!(file, content, [:exclusive])
        end
        file = Path.join(dir, "Containerfile")
        File.write!(file, source)
        with_gateway(type, revision, recipe["network"], dir, ipc, fn mounts ->
          Podman.build(connection, file, context, Path.join(dir, "image-id"), Path.join(dir, "output.log"), mounts)
        end)
      end
    after
      File.rm_rf(context)
      File.rm_rf(ipc)
    end
  rescue
    error -> {:error, "build_failed: " <> Exception.message(error)}
  end

  def runtime_names(manifest) do
    if b = manifest["build"] do
      {:ok, _, names} = compile(b["containerfile"], manifest["runtime"], b["network"])
      names
    else
      [manifest["runtime"]]
    end
  end

  def resolve_bases(source, bases, runtimes) do
    if Enum.all?(bases, &Map.has_key?(runtimes, &1)) do
      resolved = Regex.replace(~r/^FROM ([a-z][a-z0-9-]*)(?= |$)/m, source, fn _, name -> "FROM " <> Map.fetch!(runtimes,name) end)
      {:ok, resolved, Enum.map(bases, &Map.fetch!(runtimes,&1))}
    else
      {:error, "runtime_not_available"}
    end
  end

  defp verify_bases(connection, bases) do
    Enum.reduce_while(bases, :ok, fn base, :ok ->
      case Podman.verify_build_base(connection, base) do
        :ok -> {:cont, :ok}
        error -> {:halt, error}
      end
    end)
  end

  defp with_gateway(_, _, false, _, _, fun), do: fun.([])
  defp with_gateway(type, revision, true, dir, ipc, fun) do
    adapter = Path.join(dir, "proxy-entry")
    source = Application.app_dir(:curatorium, "priv/proxy_entry.c")
    case System.cmd("cc", ["-O2", "-static", "-pthread", "-Wall", "-Wextra", "-Werror", source, "-o", adapter], stderr_to_stdout: true) do
      {_, 0} ->
        File.chmod!(adapter, 0o555)
        case Gateway.start_link({{type <> "/$build", revision}, Path.join(ipc, "s")}) do
          {:ok, gateway} ->
            try do
              fun.([ipc <> ":/curatorium/ipc:ro,nosuid,nodev,noexec,z",
                adapter <> ":/curatorium/proxy-entry:ro,nosuid,nodev,z"])
            after
              GenServer.stop(gateway)
            end
          _ -> {:error, "build_gateway_failed"}
        end
      _ -> {:error, "proxy_adapter_build_failed"}
    end
  end
end

defmodule Curatorium.Application do
  use Application
  def start(_type, _args) do
    Supervisor.start_link([{Task.Supervisor, name: Curatorium.BuildSupervisor}, Curatorium.Runtime, Curatorium.Core], strategy: :one_for_all, name: Curatorium.Supervisor)
  end
end

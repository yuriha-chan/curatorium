defmodule Curatorium.Application do
  use Application
  def start(_type, _args) do
    Supervisor.start_link([Curatorium.Core], strategy: :one_for_one, name: Curatorium.Supervisor)
  end
end

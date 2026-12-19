defmodule Curatorium.MixProject do
  use Mix.Project
  def project do
    [app: :curatorium, version: "0.1.0", elixir: "~> 1.16",
     start_permanent: Mix.env() == :prod, deps: deps()]
  end
  def application do
    [extra_applications: [:logger, :crypto], mod: {Curatorium.Application, []}]
  end
  defp deps do
    [{:jason, "~> 1.4"}, {:exqlite, "~> 0.42"}]
  end
end

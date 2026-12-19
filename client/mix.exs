defmodule CuratoriumClient.MixProject do
  use Mix.Project
  def project do
    [app: :curatorium_client, version: "0.1.0", elixir: "~> 1.16",
     start_permanent: Mix.env() == :prod, deps: [{:plug_cowboy, "~> 2.7"}, {:jason, "~> 1.4"}]]
  end

  def application do
    [extra_applications: [:logger, :crypto, :ssl], mod: {CuratoriumClient.Application, []}]
  end
end

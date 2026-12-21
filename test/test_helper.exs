ExUnit.start()

defmodule Curatorium.TestConfig do
  alias Curatorium.{ConfigGit, Snapshot, Store, Policy}
  def state(db,cfg,epoch) do
    repo = ConfigGit.open(Path.join(System.tmp_dir!(),"curatorium-test-"<>Policy.token()))
    ExUnit.Callbacks.on_exit(fn -> File.rm_rf!(repo) end)
    head = ConfigGit.commit(repo,Snapshot.files(cfg),[],"test")
    Store.query(db,"INSERT INTO config_head VALUES(1,?)",[head])
    %{db: db, repo: repo, head: head, cfg: cfg, epoch: epoch, runtime: %{status: %{}}, offers: %{}, waiting: %{}, relays: %{}}
  end
end

defmodule Curatorium.StoreTest do
  use ExUnit.Case, async: true
  alias Curatorium.Store

  test "committed configuration and audit record survive reopening SQLite" do
    path = Path.join(System.tmp_dir!(), "curatorium-" <> Curatorium.Policy.token() <> ".sqlite3")
    on_exit(fn -> for suffix <- ["", "-wal", "-shm"], do: File.rm(path <> suffix) end)
    db = Store.open(path)
    Store.transaction(db, fn ->
      Store.query(db, "INSERT INTO config VALUES(1,1,?)", [~s({"containers":{}})])
      Store.audit(db, "root", "approved", %{"epoch" => 1})
    end)
    :ok = Exqlite.Sqlite3.close(db)
    db = Store.open(path)
    assert [[1, ~s({"containers":{}})]] == Store.query(db, "SELECT epoch,document FROM config")
    assert [["root","approved"]] == Store.query(db, "SELECT actor,event FROM audit")
    :ok = Exqlite.Sqlite3.close(db)
  end
end

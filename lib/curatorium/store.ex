defmodule Curatorium.Store do
  alias Exqlite.Sqlite3, as: S

  def open(path) do
    {:ok, db} = S.open(path)
    :ok = S.execute(db, """
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL, document TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS proposals (
      id TEXT PRIMARY KEY, epoch INTEGER NOT NULL, actor TEXT NOT NULL,
      change TEXT NOT NULL, review TEXT, status TEXT NOT NULL,
      created INTEGER NOT NULL, decided INTEGER
    );
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL,
      event TEXT NOT NULL, detail TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, sender TEXT NOT NULL, target TEXT NOT NULL, body TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS message_target ON messages(target, id);
    CREATE TABLE IF NOT EXISTS shared_files (name TEXT PRIMARY KEY, contents TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS schedule (id INTEGER PRIMARY KEY CHECK(id=1), last_at INTEGER NOT NULL, nonce TEXT, epoch INTEGER);
    INSERT OR IGNORE INTO schedule VALUES(1, 0, NULL, NULL);
    """)
    db
  end

  def query(db, sql, args \\ []) do
    {:ok, statement} = S.prepare(db, sql)
    try do
      :ok = S.bind(statement, args)
      rows(db, statement, [])
    after
      :ok = S.release(db, statement)
    end
  end

  defp rows(db, statement, acc) do
    case S.step(db, statement) do
      {:row, row} -> rows(db, statement, [row | acc])
      :done -> Enum.reverse(acc)
      {:error, reason} -> raise "SQLite step failed: #{inspect(reason)}"
    end
  end

  def transaction(db, fun) do
    :ok = S.execute(db, "BEGIN IMMEDIATE")
    try do
      result = fun.()
      :ok = S.execute(db, "COMMIT")
      result
    rescue
      error ->
        :ok = S.execute(db, "ROLLBACK")
        reraise error, __STACKTRACE__
    end
  end

  def audit(db, actor, event, detail) do
    query(db, "INSERT INTO audit(at,actor,event,detail) VALUES(?,?,?,?)",
      [System.system_time(:second), actor, event, Jason.encode!(detail)])
  end
end

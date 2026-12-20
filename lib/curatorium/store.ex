defmodule Curatorium.Store do
  alias Exqlite.Sqlite3, as: S

  @execution_kinds "'activity','change_proposed','change_approved','change_rejected','task_rolled_back','change_applied'"

  def open(path) do
    {:ok, db} = S.open(path)
    :ok = S.execute(db, """
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL, document TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS task_revisions (
      name TEXT NOT NULL, epoch INTEGER NOT NULL, at INTEGER NOT NULL, document TEXT NOT NULL,
      PRIMARY KEY(name,epoch)
    );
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
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
      kind TEXT NOT NULL, title TEXT, state TEXT NOT NULL, parent INTEGER, related TEXT
    );
    CREATE INDEX IF NOT EXISTS events_actor ON events(actor,id);
    CREATE TABLE IF NOT EXISTS shared_files (name TEXT PRIMARY KEY, contents TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS schedule (id INTEGER PRIMARY KEY CHECK(id=1), last_at INTEGER NOT NULL, nonce TEXT, epoch INTEGER);
    INSERT OR IGNORE INTO schedule VALUES(1, 0, NULL, NULL);
    """)
    unless Enum.any?(query(db, "PRAGMA table_info(messages)"), fn row -> Enum.at(row, 1) == "event_id" end) do
      :ok = S.execute(db, "ALTER TABLE messages ADD COLUMN event_id INTEGER")
    end
    unless Enum.any?(query(db, "PRAGMA table_info(proposals)"), fn row -> Enum.at(row, 1) == "title" end) do
      :ok = S.execute(db, "ALTER TABLE proposals ADD COLUMN title TEXT")
    end
    unless Enum.any?(query(db, "PRAGMA table_info(proposals)"), fn row -> Enum.at(row, 1) == "submitted_epoch" end) do
      :ok = S.execute(db, "ALTER TABLE proposals ADD COLUMN submitted_epoch INTEGER; UPDATE proposals SET submitted_epoch=epoch")
    end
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

  def record_task_revisions(db, epoch, cfg) do
    for name <- Map.keys(cfg["containers"]),
        snapshot = Curatorium.Policy.task_snapshot(cfg, name), snapshot != nil do
      previous = case query(db, "SELECT document FROM task_revisions WHERE name=? ORDER BY epoch DESC LIMIT 1", [name]) do
        [[doc]] -> Jason.decode!(doc)
        [] -> nil
      end
      if previous != snapshot do
        query(db, "INSERT INTO task_revisions(name,epoch,at,document) VALUES(?,?,?,?)",
          [name, epoch, System.system_time(:second), Jason.encode!(snapshot)])
      end
    end
    :ok
  end

  def task_revision(db, name, epoch) do
    case query(db, "SELECT at,document FROM task_revisions WHERE name=? AND epoch=?", [name, epoch]) do
      [[at, doc]] -> %{"epoch" => epoch, "at" => at, "snapshot" => Jason.decode!(doc)}
      [] -> nil
    end
  end

  def event(db, actor, kind, title, state, parent, related) do
    query(db, "INSERT INTO events(at,actor,kind,title,state,parent,related) VALUES(?,?,?,?,?,?,?)",
      [System.system_time(:second), actor, kind, title, state, parent, related])
    [[id]] = query(db, "SELECT last_insert_rowid()")
    id
  end

  def events(db, cursor) do
    {page, args} = if cursor == nil do
      {"SELECT * FROM events WHERE kind IN (#{@execution_kinds}) ORDER BY id DESC", []}
    else
      {"SELECT * FROM events WHERE id>? AND kind IN (#{@execution_kinds}) ORDER BY id", [cursor]}
    end
    rows = query(db, """
    WITH RECURSIVE page AS (#{page}),
    ancestry(child, parent) AS (
      SELECT id, parent FROM page
      UNION ALL
      SELECT ancestry.child, e.parent
      FROM ancestry JOIN events e ON e.id=ancestry.parent
      WHERE e.kind NOT IN (#{@execution_kinds})
    )
    SELECT p.id,p.at,p.actor,p.kind,p.title,p.state,e.id,p.related
    FROM page p JOIN ancestry a ON a.child=p.id
    LEFT JOIN events e ON e.id=a.parent
    WHERE e.id IS NULL OR e.kind IN (#{@execution_kinds})
    ORDER BY p.id
    """, args)
    Enum.map(rows, fn [id, at, actor, kind, title, state, parent, related] ->
      %{"id" => id, "at" => at, "actor" => actor, "kind" => kind, "title" => title,
        "state" => state, "parent" => parent, "related" => related}
    end)
  end

  def audit(db, actor, event, detail) do
    query(db, "INSERT INTO audit(at,actor,event,detail) VALUES(?,?,?,?)",
      [System.system_time(:second), actor, event, Jason.encode!(detail)])
  end
end

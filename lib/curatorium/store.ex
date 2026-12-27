defmodule Curatorium.Store do
  alias Exqlite.Sqlite3, as: S

  @default_page_size 100
  @maximum_page_size 1_000
  @execution_kinds "'activity','change_proposed','change_approved','change_rejected','task_rolled_back','change_applied'"

  def open(path) do
    {:ok, db} = S.open(path)
    :ok = S.execute(db, """
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL, document TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS builds (revision TEXT PRIMARY KEY, result TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS task_revisions (
      name TEXT NOT NULL, epoch INTEGER NOT NULL, at INTEGER NOT NULL, commit_hash TEXT NOT NULL, running INTEGER NOT NULL,
      PRIMARY KEY(name,epoch)
    );
    CREATE TABLE IF NOT EXISTS config_head (id INTEGER PRIMARY KEY CHECK(id=1), commit_hash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS admin_update (id INTEGER PRIMARY KEY CHECK(id=1), document TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS proposals (
      id TEXT PRIMARY KEY, actor TEXT NOT NULL, actor_storage TEXT NOT NULL, title TEXT NOT NULL,
      status TEXT NOT NULL, created INTEGER NOT NULL, decided INTEGER, latest TEXT NOT NULL, selected TEXT
    );
    CREATE TABLE IF NOT EXISTS proposal_versions (
      thread TEXT NOT NULL REFERENCES proposals(id), commit_hash TEXT NOT NULL, base_hash TEXT NOT NULL,
      actor TEXT NOT NULL, actor_storage TEXT NOT NULL, created INTEGER NOT NULL, epoch INTEGER NOT NULL,
      operations TEXT NOT NULL, reservations TEXT NOT NULL, bindings TEXT NOT NULL,
      PRIMARY KEY(thread,commit_hash)
    );
    CREATE TABLE IF NOT EXISTS proposal_reviews (
      id INTEGER PRIMARY KEY, thread TEXT NOT NULL, commit_hash TEXT NOT NULL, epoch INTEGER NOT NULL,
      actor TEXT NOT NULL, at INTEGER NOT NULL, review TEXT NOT NULL,
      FOREIGN KEY(thread,commit_hash) REFERENCES proposal_versions(thread,commit_hash)
    );
    CREATE TABLE IF NOT EXISTS proposal_comments (
      id INTEGER PRIMARY KEY, thread TEXT NOT NULL REFERENCES proposals(id), commit_hash TEXT,
      actor TEXT NOT NULL, at INTEGER NOT NULL, body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS remotes (
      name TEXT PRIMARY KEY, url TEXT NOT NULL, ref TEXT NOT NULL, registration TEXT NOT NULL, commit_hash TEXT
    );
    CREATE TABLE IF NOT EXISTS remote_fetches (
      registration TEXT NOT NULL, commit_hash TEXT NOT NULL, PRIMARY KEY(registration, commit_hash)
    );
    CREATE TABLE IF NOT EXISTS remote_merge_prepares (
      name TEXT NOT NULL, approved_head TEXT NOT NULL, remote_commit TEXT NOT NULL, document TEXT NOT NULL,
      PRIMARY KEY(name, approved_head, remote_commit)
    );
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL,
      event TEXT NOT NULL, detail TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY, sender TEXT NOT NULL, target TEXT NOT NULL, body TEXT NOT NULL, event_id INTEGER, source_identity TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS message_target ON messages(target, id);
    CREATE TABLE IF NOT EXISTS container_sleep (storage TEXT PRIMARY KEY, deadline INTEGER);
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, actor TEXT NOT NULL,
      kind TEXT NOT NULL, title TEXT, state TEXT NOT NULL, parent INTEGER, related TEXT, execution_parent INTEGER, actor_title TEXT,
      metadata TEXT, actor_storage TEXT
    );
    CREATE INDEX IF NOT EXISTS events_actor ON events(actor,id);
    CREATE INDEX IF NOT EXISTS events_execution ON events(id) WHERE kind IN (#{@execution_kinds});
    CREATE TABLE IF NOT EXISTS activity_parents (
      storage TEXT NOT NULL, event_id INTEGER NOT NULL, PRIMARY KEY(storage,event_id)
    );
    CREATE TABLE IF NOT EXISTS shared_files (name TEXT PRIMARY KEY, contents TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS schedule (id INTEGER PRIMARY KEY CHECK(id=1), last_at INTEGER NOT NULL, nonce TEXT, epoch INTEGER);
    INSERT OR IGNORE INTO schedule VALUES(1, 0, NULL, NULL);
    """)
    event_columns = Enum.map(query(db, "PRAGMA table_info(events)"), &Enum.at(&1, 1))
    for column <- ~w(actor_title metadata actor_storage), column not in event_columns do
      :ok = S.execute(db, "ALTER TABLE events ADD COLUMN #{column} TEXT")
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

  def record_task_revisions(db, epoch, cfg, repo, head, before \\ nil) do
    for name <- Map.keys(cfg["types"]),
        snapshot = Curatorium.Policy.task_snapshot(cfg, name), snapshot != nil do
      previous = if before do
        Curatorium.Policy.task_snapshot(before,name)
      else
        case query(db, "SELECT commit_hash,running FROM task_revisions WHERE name=? ORDER BY epoch DESC LIMIT 1", [name]) do
          [[hash,running]] -> Curatorium.Snapshot.task_snapshot(Curatorium.ConfigGit.read(repo,hash),name,running==1)
          [] -> nil
        end
      end
      if previous != snapshot do
        query(db, "INSERT INTO task_revisions(name,epoch,at,commit_hash,running) VALUES(?,?,?,?,?)",
          [name, epoch, System.system_time(:second),head,if(snapshot["running"],do: 1,else: 0)])
      end
    end
    :ok
  end

  def task_revision(db, repo, name, epoch) do
    case query(db, "SELECT at,commit_hash,running FROM task_revisions WHERE name=? AND epoch=?", [name, epoch]) do
      [[at, hash, running]] ->
        %{"epoch" => epoch, "at" => at, "commit"=>hash,
          "snapshot" => Curatorium.Snapshot.task_snapshot(Curatorium.ConfigGit.read(repo,hash),name,running==1)}
      [] -> nil
    end
  end

  def record_remote_merge(db, name, approved_head, remote_commit, document) do
    query(db, "INSERT OR IGNORE INTO remote_merge_prepares(name,approved_head,remote_commit,document) VALUES(?,?,?,?)",
      [name, approved_head, remote_commit, document])
    :ok
  end

  def remote_merge_document(db, name, approved_head, remote_commit) do
    case query(db, "SELECT document FROM remote_merge_prepares WHERE name=? AND approved_head=? AND remote_commit=?",
      [name, approved_head, remote_commit]) do
      [[document]] -> document
      [] -> nil
    end
  end

  def event(db, actor, kind, title, state, parent, related, actor_title \\ nil, opts \\ []) do
    query(db, """
    INSERT INTO events(at,actor,kind,title,state,parent,related,actor_title,metadata,actor_storage,execution_parent)
    VALUES(?,?,?,?,?,?,?,?,?,?,(SELECT CASE WHEN kind IN (#{@execution_kinds}) THEN id ELSE execution_parent END FROM events WHERE id=?))
    """, [System.system_time(:second), actor, kind, title, state, parent, related, actor_title,
      if(opts[:metadata], do: Jason.encode!(opts[:metadata])), opts[:actor_storage], parent])
    [[id]] = query(db, "SELECT last_insert_rowid()")
    id
  end

  def page_limit(nil), do: {:ok, @default_page_size}
  def page_limit(limit) when limit in 1..@maximum_page_size, do: {:ok, limit}
  def page_limit(_), do: {:error, "invalid_limit"}

  def cursor?(cursor), do: is_integer(cursor) and cursor >= 0 and cursor <= 9_223_372_036_854_775_807

  def events(db, before, limit) when limit in 1..@maximum_page_size do
    {where, args} = if before == nil, do: {"", []}, else: {" AND id<?", [before]}
    rows = query(db, """
      SELECT id,at,actor,kind,title,state,execution_parent,related,actor_title,metadata FROM events
      WHERE kind IN (#{@execution_kinds})#{where} ORDER BY id DESC LIMIT ?
      """, args ++ [limit + 1])
    {page, next_before} = descending_page(rows, limit)
    %{"items" => Enum.map(Enum.reverse(page), &execution_event/1), "next_before" => next_before}
  end

  def events_after(db, after_id, limit) when limit in 1..@maximum_page_size do
    rows = query(db, """
      SELECT id,at,actor,kind,title,state,execution_parent,related,actor_title,metadata FROM events
      WHERE id>? AND kind IN (#{@execution_kinds}) ORDER BY id LIMIT ?
      """, [after_id, limit])
    Enum.map(rows, &execution_event/1)
  end

  defp execution_event([id, at, actor, kind, title, state, parent, related, actor_title, metadata]) do
    %{"id" => id, "at" => at, "actor" => actor, "kind" => kind, "title" => title,
      "state" => state, "parent" => parent, "related" => related, "actor_title" => actor_title,
      "metadata" => if(metadata, do: Jason.decode!(metadata))}
  end

  def audit_page(db, before, limit) when limit in 1..@maximum_page_size do
    {where, args} = if before == nil, do: {"", []}, else: {" WHERE id<?", [before]}
    rows = query(db, "SELECT id,at,actor,event,detail FROM audit#{where} ORDER BY id DESC LIMIT ?", args ++ [limit + 1])
    {page, next_before} = descending_page(rows, limit)
    items = Enum.map(page, fn [id, at, actor, event, detail] ->
      %{"id" => id, "at" => at, "actor" => actor, "event" => event, "detail" => Jason.decode!(detail)}
    end)
    %{"items" => items, "next_before" => next_before}
  end

  defp descending_page(rows, limit) do
    {page, rest} = Enum.split(rows, limit)
    {page, if(rest == [], do: nil, else: hd(List.last(page)))}
  end

  def audit(db, actor, event, detail) do
    query(db, "INSERT INTO audit(at,actor,event,detail) VALUES(?,?,?,?)",
      [System.system_time(:second), actor, event, Jason.encode!(detail)])
  end
end

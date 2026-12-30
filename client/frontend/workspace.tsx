import { useEffect, useMemo, useState, useRef } from "react";
import {
  Folder,
  File,
  Upload,
  ChevronRight,
  ArrowUp,
  Copy,
  MoveRight,
  Trash,
  Link,
  Download,
} from "lucide-react";
import { chat, uploadFile, explain, localTime } from "./api";
import {
  Action,
  Panel,
  Refresh,
  Modal,
  Empty,
  Notice,
  IconAction,
  Field,
  TextInput,
  useUI,
} from "./ui";
type Entry = {
  name: string;
  directory: boolean;
  size?: number;
  modified?: number;
};
type PendingAction = {
  action: "copy" | "move" | "delete";
  source: string;
  to: string;
  name: string;
};
const join = (dir: string, name: string) => (dir ? dir + "/" + name : name);
const relativeShared = (value: string) =>
  value.trim().replace(/^\/shared\//, "").replace(/^\/+/, "");
export default function Workspace({
  active,
  path,
  onNavigate,
  revision,
}: {
  active: boolean;
  path: string;
  onNavigate: (path: string) => void;
  revision: number;
}) {
  const { preview, notify, refreshWorkspaceListing } = useUI();
  const [listing, setListing] = useState<{
      path: string;
      files: Entry[];
    } | null>(null),
    [refresh, setRefresh] = useState(0),
    [upload, setUpload] = useState(false),
    [selected, setSelected] = useState<File[]>([]),
    [status, setStatus] = useState<Record<string, string>>({}),
    [busy, setBusy] = useState(false),
    [query, setQuery] = useState(""),
    [sort, setSort] = useState<{ key: "name" | "date"; desc: boolean }>({
      key: "name",
      desc: false,
    }),
    [pending, setPending] = useState<PendingAction | null>(null),
    [mutating, setMutating] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const files = listing?.path === path ? listing.files : null;
  useEffect(() => {
    setQuery("");
  }, [path]);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    void chat<Entry[]>("workspace_list", { path })
      .then((r) => {
        if (alive) setListing({ path, files: r });
      })
      .catch((e) => {
        if (alive) {
          setListing({ path, files: [] });
          notify(explain(e), true);
        }
      });
    return () => {
      alive = false;
    };
  }, [path, active, refresh, revision]);
  useEffect(() => () => controller.current?.abort(), []);
  const visible = useMemo(() => {
    if (!files) return null;
    const needle = query.trim().toLocaleLowerCase();
    const selected = needle
      ? files.filter((f) => f.name.toLocaleLowerCase().includes(needle))
      : files;
    const order = sort.desc ? -1 : 1;
    return [...selected].sort((a, b) => {
      const primary =
        sort.key === "name"
          ? a.name.localeCompare(b.name)
          : (a.modified ?? 0) - (b.modified ?? 0);
      return primary !== 0 ? primary * order : a.name.localeCompare(b.name);
    });
  }, [files, query, sort]);
  const transfer = async () => {
    const own = new AbortController();
    controller.current = own;
    setBusy(true);
    try {
      for (const f of selected) {
        if (own.signal.aborted) break;
        const report = (s: string) =>
          setStatus((prev) => ({ ...prev, [f.name]: s }));
        try {
          await uploadFile(
            f,
            join(path, f.name),
            report,
            own.signal,
          );
          report("アップロード完了");
          refreshWorkspaceListing();
        } catch (e) {
          report("失敗 — " + explain(e));
        }
      }
    } finally {
      controller.current = null;
      setBusy(false);
      setSelected([]);
    }
  };
  const downloadZip = async () => {
    const archive = await chat<{ name: string; data: string }>("workspace_zip", {
      path,
    });
    const bytes = Uint8Array.from(atob(archive.data), (c) => c.charCodeAt(0));
    const url = URL.createObjectURL(
      new Blob([bytes], { type: "application/zip" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = archive.name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const openAction = (action: PendingAction["action"], entry: Entry) => {
    const source = join(path, entry.name);
    setPending({
      action,
      source,
      to: action === "copy" ? source + ".copy" : source,
      name: entry.name,
    });
  };
  const applyAction = async () => {
    if (!pending) return;
    setMutating(true);
    try {
      if (pending.action === "delete")
        await chat("workspace_delete", { path: pending.source });
      else if (pending.action === "copy")
        await chat("workspace_copy", {
          path: pending.source,
          to: relativeShared(pending.to),
        });
      else
        await chat("workspace_move", {
          path: pending.source,
          to: relativeShared(pending.to),
        });
      setPending(null);
      setRefresh((i) => i + 1);
    } finally {
      setMutating(false);
    }
  };
  return (
    <Panel
      title="共有ファイル"
      actions={
        <>
          <Refresh run={() => setRefresh((i) => i + 1)} />
          <Action run={downloadZip}>
            <Download size={16} />
            ZIPでダウンロード
          </Action>
          <Action
            variant="solid"
            run={() => {
              setUpload(true);
              setStatus({});
            }}
          >
            <Upload size={16} />
            アップロード
          </Action>
        </>
      }
    >
      <div className="breadcrumbs">
        <button onClick={() => onNavigate("")}>/shared</button>
        {path
          .split("/")
          .filter(Boolean)
          .map((p, i) => (
            <span key={i}>
              <ChevronRight size={14} />
              <button
                onClick={() =>
                  onNavigate(
                    path
                      .split("/")
                      .slice(0, i + 1)
                      .join("/"),
                  )
                }
              >
                {p}
              </button>
            </span>
          ))}
      </div>
      {path && (
        <Action
          variant="ghost"
          run={() => onNavigate(path.split("/").slice(0, -1).join("/"))}
        >
          <ArrowUp size={15} />
          親フォルダー
        </Action>
      )}
      <div className="file-toolbar">
        <TextInput
          aria-label="ファイル名で検索"
          placeholder="ファイル名で検索"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className="actions">
          <Action
            variant={sort.key === "name" ? "solid" : "outline"}
            run={() =>
              setSort((s) =>
                s.key === "name"
                  ? { key: "name", desc: !s.desc }
                  : { key: "name", desc: false },
              )
            }
          >
            名前 {sort.key === "name" ? (sort.desc ? "↓" : "↑") : ""}
          </Action>
          <Action
            variant={sort.key === "date" ? "solid" : "outline"}
            run={() =>
              setSort((s) =>
                s.key === "date"
                  ? { key: "date", desc: !s.desc }
                  : { key: "date", desc: true },
              )
            }
          >
            日時 {sort.key === "date" ? (sort.desc ? "↓" : "↑") : ""}
          </Action>
        </div>
      </div>
      <div className="file-list">
        {visible?.map((f) => {
          const target = join(path, f.name);
          return (
            <div className="file-row" key={f.name}>
              <button
                className="file-open"
                onClick={() =>
                  f.directory ? onNavigate(target) : preview(target)
                }
              >
                {f.directory ? <Folder size={18} /> : <File size={18} />}
                <span>{f.name}</span>
                <small>
                  {f.directory ? "" : (f.size ?? 0).toLocaleString() + " B"}
                </small>
                {typeof f.modified === "number" && (
                  <small>{localTime(f.modified)}</small>
                )}
                <ChevronRight size={16} />
              </button>
              <div className="file-actions">
                <IconAction
                  label={`${f.name} のパスをコピー`}
                  run={async () => {
                    await navigator.clipboard.writeText("/shared/" + target);
                    notify("パスをコピーした。");
                  }}
                >
                  <Link size={15} />
                </IconAction>
                <IconAction
                  label={`${f.name} をコピー`}
                  run={() => openAction("copy", f)}
                >
                  <Copy size={15} />
                </IconAction>
                <IconAction
                  label={`${f.name} を移動`}
                  run={() => openAction("move", f)}
                >
                  <MoveRight size={15} />
                </IconAction>
                <IconAction
                  label={`${f.name} を削除`}
                  run={() => openAction("delete", f)}
                >
                  <Trash size={15} />
                </IconAction>
              </div>
            </div>
          );
        })}
        {visible?.length === 0 && (
          <Empty>
            {query.trim() ? "該当するファイルはない。" : "ファイルはない。"}
          </Empty>
        )}
      </div>
      {pending && (
        <Modal
          title={
            pending.action === "delete"
              ? "削除"
              : pending.action === "copy"
                ? "コピー"
                : "移動"
          }
          close={() => {
            if (!mutating) setPending(null);
          }}
        >
          <p>/shared/{pending.source}</p>
          {pending.action === "delete" ? (
            <p>削除する。</p>
          ) : (
            <Field
              label={
                pending.action === "copy" ? "コピー先のパス" : "移動先のパス"
              }
            >
              <TextInput
                value={pending.to}
                disabled={mutating}
                onChange={(e) =>
                  setPending({ ...pending, to: e.target.value })
                }
              />
            </Field>
          )}
          {pending.action !== "delete" && (
            <small>/shared/{relativeShared(pending.to)}</small>
          )}
          <div className="actions">
            <Action
              variant="solid"
              tone={pending.action === "delete" ? "danger" : "primary"}
              disabled={mutating}
              run={applyAction}
            >
              {pending.action === "delete"
                ? "削除"
                : pending.action === "copy"
                  ? "コピー"
                  : "移動"}
            </Action>
            <Action disabled={mutating} run={() => setPending(null)}>
              取り消す
            </Action>
          </div>
        </Modal>
      )}
      {upload && (
        <Modal
          title="アップロード"
          close={() => {
            if (!busy) setUpload(false);
          }}
        >
          <p>/shared{path ? "/" + path : ""}</p>
          <input
            type="file"
            multiple
            disabled={busy}
            onChange={(e) => setSelected(Array.from(e.target.files ?? []))}
          />
          {selected.map((f) => (
            <div key={f.name}>
              {f.name} · {f.size.toLocaleString()} B
            </div>
          ))}
          {Object.entries(status).map(([name, s]) => (
            <Notice key={name} error={s.startsWith("失敗")}>
              {name}：{s}
            </Notice>
          ))}
          <Action
            variant="solid"
            disabled={busy || !selected.length}
            run={transfer}
          >
            アップロード
          </Action>
          {busy && (
            <Action run={() => controller.current?.abort()}>中止</Action>
          )}
        </Modal>
      )}
    </Panel>
  );
}

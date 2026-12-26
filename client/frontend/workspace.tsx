import { useEffect, useState, useRef } from "react";
import { Folder, File, Upload, ChevronRight, ArrowUp } from "lucide-react";
import { chat, uploadFile, explain, type Reply } from "./api";
import { Action, Panel, Refresh, Modal, Empty, Notice, useUI } from "./ui";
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
  const [listing, setListing] = useState<{ path: string; files: Reply[] } | null>(null),
    [refresh, setRefresh] = useState(0),
    [upload, setUpload] = useState(false),
    [selected, setSelected] = useState<File[]>([]),
    [status, setStatus] = useState<Record<string, string>>({}),
    [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const files = listing?.path === path ? listing.files : null;
  useEffect(() => {
    if (!active) return;
    let alive = true;
    void chat("workspace_list", { path })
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
            path ? path + "/" + f.name : f.name,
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
  return (
    <Panel
      title="共有ファイル"
      actions={
        <>
          <Refresh run={() => setRefresh((i) => i + 1)} />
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
      <div className="file-list">
        {files?.map((f) => (
          <button
            className="file-row"
            key={f.name}
            onClick={() => {
              const p = path ? path + "/" + f.name : f.name;
              f.directory ? onNavigate(p) : preview(p);
            }}
          >
            {f.directory ? <Folder size={18} /> : <File size={18} />}
            <span>{f.name}</span>
            <small>{f.directory ? "" : f.size.toLocaleString() + " B"}</small>
            <ChevronRight size={16} />
          </button>
        ))}
        {files?.length === 0 && <Empty>ファイルはない。</Empty>}
      </div>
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

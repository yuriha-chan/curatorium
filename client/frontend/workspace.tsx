import { useEffect, useState, useRef } from "react";
import { Folder, File, Upload, ChevronRight, ArrowUp } from "lucide-react";
import { chat, uploadFile, explain, type Reply } from "./api";
import { Action, Panel, Refresh, Modal, Empty, Notice, useUI } from "./ui";
export default function Workspace({ active }: { active: boolean }) {
  const { preview, notify, invalidateWidgets } = useUI();
  const [path, setPath] = useState(""),
    [files, setFiles] = useState<Reply[]>([]),
    [upload, setUpload] = useState(false),
    [selected, setSelected] = useState<File[]>([]),
    [status, setStatus] = useState<Record<string, string>>({}),
    [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const reload = async () => setFiles(await chat("workspace_list", { path }));
  useEffect(() => {
    if (!active) return;
    let alive = true;
    void chat("workspace_list", { path })
      .then((r) => {
        if (alive) setFiles(r);
      })
      .catch((e) => notify(explain(e), true));
    return () => {
      alive = false;
    };
  }, [path, active]);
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
          invalidateWidgets();
        } catch (e) {
          report("失敗 — " + explain(e));
        }
      }
      await reload();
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
          <Refresh run={reload} />
          <Action
            variant="solid"
            colorPalette="blue"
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
        <button onClick={() => setPath("")}>/shared</button>
        {path
          .split("/")
          .filter(Boolean)
          .map((p, i) => (
            <span key={i}>
              <ChevronRight size={14} />
              <button
                onClick={() =>
                  setPath(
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
          run={() => setPath(path.split("/").slice(0, -1).join("/"))}
        >
          <ArrowUp size={15} />
          親フォルダー
        </Action>
      )}
      <div className="file-list">
        {files.map((f) => (
          <button
            className="file-row"
            key={f.name}
            onClick={() => {
              const p = path ? path + "/" + f.name : f.name;
              f.directory ? setPath(p) : preview(p);
            }}
          >
            {f.directory ? <Folder size={18} /> : <File size={18} />}
            <span>{f.name}</span>
            <small>{f.directory ? "" : f.size.toLocaleString() + " B"}</small>
            <ChevronRight size={16} />
          </button>
        ))}
        {!files.length && <Empty>ファイルはない。</Empty>}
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
            colorPalette="blue"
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

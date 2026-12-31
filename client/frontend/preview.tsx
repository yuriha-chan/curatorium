import { useEffect, useMemo, useRef, useState } from "react";
import { CheckCircle, Clock3, Download } from "lucide-react";
import { statShared, readShared, writeShared, explain } from "./api";
import { Action, Area, Busy, Notice, Status, useUI } from "./ui";
import { imageBlob } from "./images";
const LARGE_FILE_BYTES = 256 * 1024;
export function useBlob(blob: Blob | null) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    if (!blob) {
      setUrl("");
      return;
    }
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return url;
}
export function ImageView({ blob, alt }: { blob: Blob; alt: string }) {
  const url = useBlob(blob);
  return url ? <img className="rendered-image" src={url} alt={alt} /> : null;
}
export default function Preview({ path }: { path: string }) {
  const { refreshWorkspaceListing } = useUI();
  const [meta, setMeta] = useState<{
      directory: boolean;
      size?: number;
    } | null>(null),
    [loadLarge, setLoadLarge] = useState(false),
    [data, setData] = useState<Uint8Array | null>(null),
    [error, setError] = useState(""),
    [editing, setEditing] = useState(false),
    [saving, setSaving] = useState(false),
    [saved, setSaved] = useState(false),
    [saveError, setSaveError] = useState("");
  const editor = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    let active = true;
    setMeta(null);
    setData(null);
    setError("");
    void statShared(path).then(
      (r) => {
        if (active) setMeta(r);
      },
      (e) => {
        if (active) setError(explain(e));
      },
    );
    return () => {
      active = false;
    };
  }, [path]);
  useEffect(() => {
    if (!meta) return;
    if (meta.directory) {
      setError("ディレクトリは開けない。");
      return;
    }
    if ((meta.size ?? 0) > LARGE_FILE_BYTES && !loadLarge) return;
    let active = true;
    void readShared(path).then(
      (bytes) => {
        if (active) setData(bytes);
      },
      (e) => {
        if (active) setError(explain(e));
      },
    );
    return () => {
      active = false;
    };
  }, [path, meta, loadLarge]);
  const file = useMemo(() => {
    if (!data) return null;
    try {
      return { image: imageBlob(data, path) };
    } catch {
      try {
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
        if (!text.includes("\0")) return { text };
      } catch {}
      return null;
    }
  }, [data, path]);
  const save = async () => {
    const text = editor.current?.value;
    if (text === undefined || file?.text === undefined) return;
    if (text === file.text.replace(/\r\n?/g, "\n")) return;
    const useCRLF = file.text.includes("\r\n") &&
      !/[\r\n]/.test(file.text.replaceAll("\r\n", ""));
    const bytes = new TextEncoder().encode(useCRLF ? text.replaceAll("\n", "\r\n") : text);
    setSaving(true);
    setSaved(false);
    setSaveError("");
    try {
      await writeShared(path, bytes);
      setData(bytes);
      setSaved(true);
      refreshWorkspaceListing();
    } catch (e) {
      setSaveError(explain(e));
    } finally {
      setSaving(false);
    }
  };
  const download = useMemo(
    () =>
      data
        ? new Blob([new Uint8Array(data)], { type: "application/octet-stream" })
        : null,
    [data],
  );
  const blob = useBlob(download);
  return error ? (
    <Notice error>{error}</Notice>
  ) : !meta ? (
    <Busy />
  ) : (meta.size ?? 0) > LARGE_FILE_BYTES && !loadLarge ? (
    <>
      <Notice>
        このファイルは {(meta.size ?? 0).toLocaleString()}{" "}
        B と大きいため、既定では読み込まない。
      </Notice>
      <div className="actions">
        <Action variant="solid" run={() => setLoadLarge(true)}>
          読み込む
        </Action>
      </div>
    </>
  ) : !data ? (
    <Busy />
  ) : (
    <>
      <div className="spread">
        <small>{data.length.toLocaleString()} B</small>
        <a
          className="download-link"
          href={blob}
          download={path.split("/").at(-1)}
        >
          <Download size={16} />
          ダウンロード
        </a>
      </div>
      {file?.image ? (
        <ImageView blob={file.image} alt={path} />
      ) : file?.text !== undefined ? (
        editing ? (
          <>
            <Area
              ref={editor}
              aria-label="ファイルの本文"
              className="file-editor"
              defaultValue={file.text}
              onChange={() => setSaved(false)}
              rows={14}
              disabled={saving}
              autoFocus
            />
            {saveError && <Notice error>保存失敗：{saveError}</Notice>}
            <div className="actions">
              <Action variant="solid" disabled={saving} run={save}>保存</Action>
              <span role="status">
                {saving ? (
                  <Status tone="info"><Clock3 size={14} aria-hidden="true" /> 保存中…</Status>
                ) : saved ? (
                  <Status tone="success"><CheckCircle size={14} aria-hidden="true" /> 保存済み</Status>
                ) : null}
              </span>
              <Action disabled={saving} run={() => setEditing(false)}>編集を取り消す</Action>
            </div>
          </>
        ) : (
          <>
            <pre className="file-preview">{file.text}</pre>
            <div className="actions">
              <Action run={() => {
                setSaveError("");
                setSaved(false);
                setEditing(true);
              }}>編集</Action>
            </div>
          </>
        )
      ) : (
        <Notice>この形式はダウンロードして確認する。</Notice>
      )}
    </>
  );
}

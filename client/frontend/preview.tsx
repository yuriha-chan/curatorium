import { useEffect, useMemo, useState } from "react";
import { Download } from "lucide-react";
import { readShared, explain } from "./api";
import { Action, Busy, Notice } from "./ui";
import { imageBlob } from "./images";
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
  const [data, setData] = useState<Uint8Array | null>(null),
    [error, setError] = useState(""),
    [image, setImage] = useState<Blob | null>(null),
    [text, setText] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    setData(null);
    setImage(null);
    setText(null);
    setError("");
    void readShared(path).then(
      (b) => {
        if (!active) return;
        setData(b);
        try {
          setImage(imageBlob(b, path));
        } catch {
          try {
            const t = new TextDecoder("utf-8", { fatal: true }).decode(b);
            if (!t.includes("\0")) setText(t);
          } catch {}
        }
      },
      (e) => {
        if (active) setError(explain(e));
      },
    );
    return () => {
      active = false;
    };
  }, [path]);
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
      {image ? (
        <ImageView blob={image} alt={path} />
      ) : text !== null ? (
        <pre className="file-preview">{text}</pre>
      ) : (
        <Notice>この形式はダウンロードして確認する。</Notice>
      )}
    </>
  );
}

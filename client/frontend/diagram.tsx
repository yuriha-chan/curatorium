import { useEffect, useState } from "react";
import mermaid from "mermaid";
import { svgImage } from "./images";
import { ImageView } from "./preview";
import { explain } from "./api";
mermaid.initialize({
  startOnLoad: false,
  securityLevel: "strict",
  suppressErrorRendering: true,
});
let seq = 0;
export default function Diagram({ source }: { source: string }) {
  const [blob, setBlob] = useState<Blob | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    if (/%%\s*\{|^\s*---\s*$/m.test(source)) {
      setError("Mermaidの設定ディレクティブは使用できない。");
      return;
    }
    void mermaid
      .render("diagram" + ++seq, source)
      .then(({ svg }) => {
        if (active) setBlob(svgImage(svg));
      })
      .catch((e) => {
        if (active) setError(explain(e));
      });
    return () => {
      active = false;
    };
  }, [source]);
  return error ? (
    <>
      <pre>{source}</pre>
      <small>{error}</small>
    </>
  ) : blob ? (
    <ImageView blob={blob} alt="Mermaid" />
  ) : (
    <pre>{source}</pre>
  );
}

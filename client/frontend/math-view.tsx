import { useMemo } from "react";
import temml from "temml";
import DOMPurify from "dompurify";
export default function MathView({
  source,
  display,
}: {
  source: string;
  display: boolean;
}) {
  const html = useMemo(() => {
    try {
      return DOMPurify.sanitize(
        temml.renderToString(source, {
          displayMode: display,
          throwOnError: true,
          trust: false,
        }),
        {
          USE_PROFILES: { mathMl: true },
          FORBID_TAGS: ["annotation-xml", "style"],
        },
      );
    } catch {
      return "";
    }
  }, [source, display]);
  return html ? (
    <>
      <link rel="stylesheet" href="/math.css" precedence="default" />
      <span
        className={display ? "math-display" : "math-inline"}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </>
  ) : (
    <code>{source}</code>
  );
}

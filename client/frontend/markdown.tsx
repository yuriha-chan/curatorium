import {
  lazy,
  Suspense,
  useEffect,
  useState,
  Children,
  isValidElement,
  type ReactElement,
} from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { readShared, explain } from "./api";
import { useUI, Notice } from "./ui";
import { imageBlob } from "./images";
import { ImageView } from "./preview";
const MathView = lazy(() => import("./math-view"));
const Diagram = lazy(() => import("./diagram"));
const Widget = lazy(() => import("./widgets"));
const Code = lazy(() => import("./code-view"));
const valid = (p: string) =>
  p.startsWith("/shared/") &&
  p
    .slice(8)
    .split("/")
    .every((x) => x !== "" && x !== "." && x !== ".." && !x.includes("\0"));
function SharedImage({ path, alt }: { path: string; alt: string }) {
  const [blob, setBlob] = useState<Blob | null>(null),
    [error, setError] = useState("");
  const { revision } = useUI();
  useEffect(() => {
    let active = true;
    void readShared(path)
      .then((data) => {
        if (active) setBlob(imageBlob(data, path));
      })
      .catch((e) => {
        if (active) setError(explain(e));
      });
    return () => {
      active = false;
    };
  }, [path, revision]);
  return error ? (
    <span>
      {alt}: {error}
    </span>
  ) : blob ? (
    <ImageView blob={blob} alt={alt} />
  ) : (
    <span>{alt || "画像"}</span>
  );
}
export default function Markdown({
  content,
  rich = true,
}: {
  content: string;
  rich?: boolean;
}) {
  const { preview } = useUI();
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        skipHtml
        components={{
          a: ({ href, children }) =>
            href && valid(href) ? (
              <a
                href={href}
                onClick={(e) => {
                  e.preventDefault();
                  preview(href);
                }}
              >
                {children}
              </a>
            ) : (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {children}
              </a>
            ),
          img: ({ src, alt }) =>
            typeof src === "string" && valid(src) ? (
              <SharedImage path={src} alt={alt ?? ""} />
            ) : (
              <span>{alt ?? "外部画像"}</span>
            ),
          code: ({ className, children }) =>
            className?.includes("math-inline") && rich ? (
              <Suspense fallback={<code>{children}</code>}>
                <MathView source={String(children)} display={false} />
              </Suspense>
            ) : (
              <code className={className}>{children}</code>
            ),
          pre: ({ children }) => {
            const c = Children.toArray(children)[0];
            if (!isValidElement(c)) return <pre>{children}</pre>;
            const props = (
              c as ReactElement<{ className?: string; children?: string }>
            ).props;
            const lang = props.className?.match(/language-([^ ]+)/)?.[1] ?? "",
              source = String(props.children ?? "").replace(/\n$/, "");
            if (!rich) return <pre>{children}</pre>;
            return (
              <Suspense fallback={<pre>{source}</pre>}>
                {lang === "mermaid" ? (
                  <Diagram source={source} />
                ) : lang === "widget" ? (
                  <Widget source={source} />
                ) : lang === "math" ? (
                  <MathView source={source} display />
                ) : (
                  <Code source={source} language={lang} />
                )}
              </Suspense>
            );
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

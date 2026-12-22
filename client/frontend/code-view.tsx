import hljs from "highlight.js/lib/core";
import python from "highlight.js/lib/languages/python";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import json from "highlight.js/lib/languages/json";
import bash from "highlight.js/lib/languages/bash";
import elixir from "highlight.js/lib/languages/elixir";
import yaml from "highlight.js/lib/languages/yaml";
import sql from "highlight.js/lib/languages/sql";
import diff from "highlight.js/lib/languages/diff";
import xml from "highlight.js/lib/languages/xml";
import css from "highlight.js/lib/languages/css";
for (const [n, l] of Object.entries({
  python,
  javascript,
  typescript,
  json,
  bash,
  elixir,
  yaml,
  sql,
  diff,
  xml,
  css,
}))
  hljs.registerLanguage(n, l);
export default function Code({
  source,
  language,
}: {
  source: string;
  language: string;
}) {
  const html = hljs.getLanguage(language)
    ? hljs.highlight(source, { language, ignoreIllegals: true }).value
    : null;
  return (
    <pre className="code-view">
      {html ? (
        <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
      ) : (
        <code>{source}</code>
      )}
    </pre>
  );
}

import type { CSSProperties, ReactNode } from "react";
import { LocalButton } from "./controls";
import type { Presentation, ViewNode } from "../view-data";
const spaces = { none: "0", small: "var(--s1)", medium: "var(--s2)" };
function css(s?: Presentation): CSSProperties {
  if (!s) return {};
  return {
    color: s.color,
    backgroundColor: s.background,
    border:
      s.borderColor === undefined ? undefined : "1px solid " + s.borderColor,
    fontWeight: s.weight,
    fontFamily:
      s.font === "mono"
        ? "monospace"
        : s.font === "body"
          ? "inherit"
          : undefined,
    fontSize:
      s.size === "small"
        ? "0.875em"
        : s.size === "large"
          ? "1.2em"
          : s.size === "normal"
            ? "1em"
            : undefined,
    textAlign: s.align,
    fontStyle:
      s.italic === undefined ? undefined : s.italic ? "italic" : "normal",
    padding: s.padding === undefined ? undefined : spaces[s.padding],
    gap: s.gap === undefined ? undefined : spaces[s.gap],
  };
}

export function WidgetView({
  content,
  run,
  disabled,
}: {
  content: ViewNode;
  run: (action: number) => void;
  disabled: boolean;
}) {
  function render(n: ViewNode, key: string): ReactNode {
    const style = css(n.style);
    switch (n.type) {
      case "text":
        return (
          <span key={key} className="widget-view-text" style={style}>
            {n.text}
          </span>
        );
      case "button":
        return (
          <LocalButton
            key={key}
            style={style}
            disabled={disabled || n.disabled}
            onClick={() => run(n.action)}
          >
            {n.label}
          </LocalButton>
        );
      case "inline":
        return (
          <span key={key} className="widget-view-inline" style={style}>
            {n.children.map((c, i) => render(c, key + "." + i))}
          </span>
        );
      case "column":
      case "row":
      case "grid":
        return (
          <div
            key={key}
            className={"widget-" + n.type}
            style={{
              ...style,
              ...(n.type === "grid"
                ? {
                    gridTemplateColumns:
                      "repeat(" + (n.columns ?? 3) + ", minmax(0,1fr))",
                  }
                : {}),
            }}
          >
            {n.children.map((c, i) => render(c, key + "." + i))}
          </div>
        );
    }
  }
  return <div className="widget-view">{render(content, "root")}</div>;
}

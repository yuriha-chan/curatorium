// Maps checked data to fixed native/React elements. No loading, API calls,
// Worker messages, app context, or raw DOM/CSS/HTML from the definition.
import { useEffect, useState, type ReactNode } from "react";
import { LocalButton, LocalNotice } from "./controls";
import { Framebuffer } from "./framebuffer";
import { WidgetView } from "./view";
import { Plot } from "./plot";
import type { Node, WidgetDefinition } from "../definition";
import type { WidgetRuntime } from "../runtime";
import { finite } from "../protocol";
import { formatNumber } from "./number-format";

export function WidgetRenderer({
  definition,
  runtime,
}: {
  definition: WidgetDefinition;
  runtime: WidgetRuntime;
}) {
  const {
    state,
    outputs,
    frames,
    viewContents,
    error,
    working,
    stopped,
    hasWasm,
    update,
    action,
  } = runtime;
  // Keep short calculations from flashing the cancel control. The delay is
  // visual only; calculation ordering and cancellation are unchanged.
  const [showStop, setShowStop] = useState(false);
  useEffect(() => {
    if (!working) {
      setShowStop(false);
      return;
    }
    const timer = setTimeout(() => setShowStop(true), 300);
    return () => clearTimeout(timer);
  }, [working]);
  const disabled = !hasWasm || working || stopped || !!error;
  const restart = stopped || !!error;
  const showRuntimeAction = restart || (working && showStop);
  function render(n: Node, key: string): ReactNode {
    switch (n.type) {
      case "column":
      case "row":
      case "grid":
        return (
          <div
            key={key}
            className={"widget-" + n.type}
            style={
              n.type === "grid"
                ? {
                    gridTemplateColumns:
                      "repeat(" + n.columns + ", minmax(0,1fr))",
                  }
                : undefined
            }
          >
            {n.children.map((x, i) => render(x, key + "." + i))}
          </div>
        );
      case "text":
        return <p key={key}>{n.text}</p>;
      case "output":
        return (
          <div key={key} className="widget-output">
            <span>{n.label}</span>
            <output>
              {formatNumber(
                n.ref !== undefined ? state[n.ref] : outputs[n.index],
                n.format,
              )}
            </output>
          </div>
        );
      case "button":
        return (
          <LocalButton
            key={key}
            onClick={() => action(n.action)}
            disabled={disabled}
          >
            {n.label}
          </LocalButton>
        );
      case "checkbox":
        return (
          <label key={key} className="check">
            <input
              type="checkbox"
              checked={state[n.id] !== 0}
              onChange={(e) => update({ [n.id]: Number(e.target.checked) })}
            />
            {n.label}
          </label>
        );
      case "number":
      case "range":
        return (
          <label key={key} className="field">
            {n.label}
            <input
              type={n.type}
              value={state[n.id]}
              min={n.min}
              max={n.max}
              step={n.step ?? "any"}
              onChange={(e) => {
                const v = e.target.valueAsNumber;
                if (finite(v)) update({ [n.id]: v });
              }}
            />
            {n.type === "range" && (
              <output>{formatNumber(state[n.id], n.format)}</output>
            )}
          </label>
        );
      case "color":
        return (
          <label key={key} className="field">
            {n.label}
            <input
              type="color"
              value={
                "#" +
                Math.max(0, Math.min(0xffffff, Math.round(state[n.id])))
                  .toString(16)
                  .padStart(6, "0")
              }
              onChange={(e) =>
                update({ [n.id]: parseInt(e.target.value.slice(1), 16) })
              }
            />
          </label>
        );
      case "graph":
      case "canvas":
        return <Plot key={key} node={n} state={state} change={update} />;
      case "framebuffer":
        return (
          <Framebuffer
            key={key}
            descriptor={n.descriptor}
            pointer={n.pointer}
            frame={frames.get(n.descriptor.id)}
            label={n.label}
            change={update}
          />
        );
      case "view": {
        const content =
          n.source.type === "literal"
            ? n.source.content
            : viewContents.get(n.source.id);
        return content ? (
          <WidgetView
            key={key}
            content={content}
            disabled={disabled}
            run={action}
          />
        ) : (
          <small key={key}>表示を待機中</small>
        );
      }
    }
  }
  return (
    <>
      {render(definition.tree, "root")}
      {error && <LocalNotice>{error}</LocalNotice>}
      {hasWasm && (
        <div className="widget-runtime-controls">
          <LocalButton
            onClick={restart ? runtime.restart : runtime.stop}
            disabled={!showRuntimeAction}
            style={{ visibility: showRuntimeAction ? "visible" : "hidden" }}
          >
            {restart ? "再起動" : "計算を中止"}
          </LocalButton>
        </div>
      )}
    </>
  );
}

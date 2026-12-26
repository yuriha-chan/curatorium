// No authenticated actions are passed into the widget subtree.
import { Component, useEffect, useState, type ReactNode } from "react";
import { loadWidget, type LoadedWidget } from "./widget-loader";
import { errorMessage } from "./widget/protocol";
import { LocalNotice } from "./widget/render/controls";
import { useWidgetRuntime } from "./widget/runtime";
import { WidgetRenderer } from "./widget/render/render";

export default function Widget({ source }: { source: string }) {
  const [loaded, setLoaded] = useState<LoadedWidget | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    loadWidget(source)
      .then((next) => {
        if (active) {
          setError("");
          setLoaded((prev) =>
            prev?.fingerprint === next.fingerprint ? prev : next,
          );
        }
      })
      .catch((e) => {
        if (active) {
          setError(errorMessage(e));
          setLoaded(null);
        }
      });
    return () => {
      active = false;
    };
  }, [source]);
  return (
    <div className="dynamic-widget">
      {error ? (
        <LocalNotice>{error}</LocalNotice>
      ) : loaded ? (
        <WidgetBoundary key={loaded.fingerprint}>
          <WidgetBody definition={loaded.definition} wasm={loaded.wasm} />
        </WidgetBoundary>
      ) : (
        <small>ウィジェットを読み込み中</small>
      )}
    </div>
  );
}
class WidgetBoundary extends Component<
  { children: ReactNode },
  { error: string }
> {
  state = { error: "" };
  static getDerivedStateFromError(e: unknown) {
    return { error: errorMessage(e) };
  }
  render() {
    return this.state.error ? (
      <LocalNotice>{this.state.error}</LocalNotice>
    ) : (
      this.props.children
    );
  }
}
function WidgetBody({
  definition,
  wasm,
}: Pick<LoadedWidget, "definition" | "wasm">) {
  const runtime = useWidgetRuntime(definition, wasm);
  return <WidgetRenderer definition={definition} runtime={runtime} />;
}

import { Component, useEffect, useRef, useState, type ReactNode } from "react";
import { readShared, explain, type Reply } from "./api";
import { Action, Check, Notice, TextInput, useUI } from "./ui";
import {
  Framebuffer,
  type FramebufferDescriptor,
  type FramebufferImage,
  type FramebufferPointer,
  type UpdateWidgetState,
} from "./framebuffer";
import { WidgetView, parseView, type ViewDescriptor } from "./widget-view";
type Value = number | { ref: string };
type State = Record<string, number>;
type NodeDef = {
  type: string;
  id?: string;
  label?: string;
  text?: string;
  value?: number;
  min?: number;
  max?: number;
  step?: number;
  children?: NodeDef[];
  columns?: number;
  action?: number;
  ref?: string;
  index?: number;
  points?: { x: Value; y: Value }[];
  series?: { points: { x: Value; y: Value }[]; color?: string }[];
  shapes?: {
    type: "polygon" | "points" | "line";
    points: { x: Value; y: Value }[];
    color?: string;
    draggable?: boolean;
  }[];
  xMin?: number;
  xMax?: number;
  yMin?: number;
  yMax?: number;
  content?: unknown;
  length?: number | string;
  width?: number;
  height?: number;
  offset?: number | string;
  pointer?: FramebufferPointer;
};
type Definition = {
  version?: number;
  widgets?: NodeDef[];
  layout?: NodeDef;
  state?: { id: string; value: number }[];
  wasm?: string;
  export?: string;
  writeback?: string[];
};
const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
const pathOK = (p: unknown): p is string =>
  typeof p === "string" &&
  p.startsWith("/shared/") &&
  p
    .slice(8)
    .split("/")
    .every((x) => x !== "" && x !== "." && x !== ".." && !x.includes("\0"));
const color = (v: unknown) =>
  typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : "#2563eb";
const value = (v: Value, s: State): number =>
  finite(v) ? v : v && typeof v === "object" && finite(s[v.ref]) ? s[v.ref] : 0;
const text = (v: unknown) => (typeof v === "string" ? v : "");
function validate(d: Definition, params: Reply) {
  if (!d || typeof d !== "object") throw new Error("定義が不正である。");
  const state: State = Object.create(null);
  const defaults = d.state ?? [];
  const layout = d.layout ?? { type: "column", children: d.widgets ?? [] };
  const ids = new Set<string>();
  const stateKeys: string[] = [];
  const framebuffers: FramebufferDescriptor[] = [];
  const views: ViewDescriptor[] = [];
  const staticViews = new Map<NodeDef, ReturnType<typeof parseView>>();
  for (const x of defaults) {
    if (typeof x.id !== "string" || !x.id || ids.has(x.id) || !finite(x.value))
      throw new Error("stateの定義が不正である。");
    ids.add(x.id);
    stateKeys.push(x.id);
    state[x.id] = finite(params[x.id]) ? params[x.id] : x.value;
  }
  let ordinal = 0,
    outputs = 0;
  const inputIds: string[] = [];
  const walk = (n: NodeDef): NodeDef => {
    if (!n || typeof n !== "object")
      throw new Error("ウィジェットの定義が不正である。");
    const type = n.type;
    if (
      ![
        "column",
        "row",
        "grid",
        "text",
        "output",
        "number",
        "range",
        "checkbox",
        "color",
        "button",
        "graph",
        "canvas",
        "view",
        "framebuffer",
      ].includes(type)
    )
      throw new Error("未対応のウィジェット: " + type);
    if (["column", "row", "grid"].includes(type)) {
      if (!Array.isArray(n.children)) throw new Error("childrenが必要である。");
      return { ...n, children: n.children.map(walk) };
    }
    if (["number", "range", "checkbox", "color"].includes(type)) {
      const id = n.id ?? "input" + ordinal++;
      if (!ids.has(id)) {
        if (!finite(n.value)) throw new Error("数値の初期値を指定する。");
        ids.add(id);
        stateKeys.push(id);
        state[id] = finite(params[id]) ? params[id] : n.value;
      }
      if (!inputIds.includes(id)) inputIds.push(id);
      if (
        type === "range" &&
        (!finite(n.min) ||
          !finite(n.max) ||
          !finite(n.step) ||
          n.max < n.min ||
          n.step <= 0)
      )
        throw new Error("rangeの範囲が不正である。");
      return { ...n, id };
    }
    if (type === "output") return { ...n, index: n.index ?? outputs++ };
    if (type === "button" && !finite(n.action))
      throw new Error("buttonのactionが必要である。");
    if (type === "view") {
      if (d.version !== 2) throw new Error("viewにはversion 2が必要である。");
      if (n.content !== undefined) {
        if (n.offset !== undefined || n.length !== undefined)
          throw new Error("viewのcontentとメモリ参照は併用できない。");
        staticViews.set(n, parseView(n.content));
        return n;
      }
      const { id, length } = n;
      const offset = n.offset ?? 0;
      const location = (v: unknown) =>
        (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) ||
        (typeof v === "string" && v.length > 0);
      if (
        !d.wasm ||
        typeof id !== "string" ||
        !id ||
        views.some((v) => v.id === id) ||
        !location(offset) ||
        length === undefined ||
        !location(length)
      )
        throw new Error("viewのメモリ参照が不正である。");
      views.push({ id, offset, length });
      return n;
    }
    if (type === "framebuffer") {
      const { id, width, height, pointer } = n;
      const offset = n.offset ?? 0;
      if (d.version !== 2 || !d.wasm)
        throw new Error("framebufferにはversion 2とWASMが必要である。");
      if (
        typeof id !== "string" ||
        !id ||
        framebuffers.some((f) => f.id === id) ||
        typeof width !== "number" ||
        !Number.isSafeInteger(width) ||
        width <= 0 ||
        typeof height !== "number" ||
        !Number.isSafeInteger(height) ||
        height <= 0 ||
        !Number.isSafeInteger(width * height * 4) ||
        !(
          (typeof offset === "number" &&
            Number.isSafeInteger(offset) &&
            offset >= 0) ||
          (typeof offset === "string" && offset.length > 0)
        )
      )
        throw new Error("framebufferの定義が不正である。");
      if (pointer !== undefined) {
        if (
          !pointer ||
          typeof pointer !== "object" ||
          typeof pointer.x !== "string" ||
          typeof pointer.y !== "string" ||
          (pointer.pressed !== undefined && typeof pointer.pressed !== "string")
        )
          throw new Error("pointerの定義が不正である。");
        const refs = [
          pointer.x,
          pointer.y,
          ...(pointer.pressed === undefined ? [] : [pointer.pressed]),
        ];
        if (
          refs.some((ref) => !ids.has(ref)) ||
          new Set(refs).size !== refs.length
        )
          throw new Error("pointerには異なる宣言済み状態IDを指定する。");
      }
      framebuffers.push({ id, width, height, offset });
      return n;
    }
    if (type === "graph" || type === "canvas") {
      const validValue = (v: unknown) =>
        finite(v) ||
        (!!v &&
          typeof v === "object" &&
          typeof (v as Reply).ref === "string" &&
          ids.has((v as Reply).ref));
      const validPoints = (points: unknown) =>
        Array.isArray(points) &&
        points.every(
          (p) =>
            p && typeof p === "object" && validValue(p.x) && validValue(p.y),
        );
      if (
        n.series !== undefined &&
        (!Array.isArray(n.series) ||
          n.series.some((s) => !s || !validPoints(s.points)))
      )
        throw new Error("seriesの点が不正である。");
      if (
        n.shapes !== undefined &&
        (!Array.isArray(n.shapes) ||
          n.shapes.some(
            (s) =>
              !s ||
              !["polygon", "points", "line"].includes(s.type) ||
              !validPoints(s.points),
          ))
      )
        throw new Error("shapesの点が不正である。");
    }
    return n;
  };
  const tree = walk(layout);
  if (d.version === 2 && d.writeback?.some((k) => !ids.has(k)))
    throw new Error("writebackに未定義のstateがある。");
  return {
    tree,
    state,
    framebuffers,
    views,
    staticViews,
    keys: d.version === 2 ? stateKeys : inputIds,
  };
}
export default function Widget({ source }: { source: string }) {
  const { revision } = useUI();
  const [loaded, setLoaded] = useState<{
      def: Definition;
      fingerprint: string;
      wasm?: Uint8Array;
      params: Reply;
    } | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const ref = JSON.parse(source);
        if (!pathOK(ref.path)) throw new Error("共有領域の定義を指定する。");
        const raw = new TextDecoder("utf-8", { fatal: true }).decode(
          await readShared(ref.path),
        );
        const def = JSON.parse(raw) as Definition;
        let wasm: Uint8Array | undefined;
        if (def.wasm !== undefined) {
          if (!pathOK(def.wasm)) throw new Error("WASMは共有領域を指定する。");
          wasm = await readShared(def.wasm);
        }
        const digest = wasm
          ? Array.from(
              new Uint8Array(
                await crypto.subtle.digest("SHA-256", new Uint8Array(wasm)),
              ),
            ).join(",")
          : "";
        const fingerprint = raw + ":" + digest + ":" + source;
        if (active) {
          setError("");
          setLoaded((prev) =>
            prev?.fingerprint === fingerprint
              ? prev
              : {
                  def,
                  fingerprint,
                  wasm,
                  params:
                    ref.data && typeof ref.data === "object" ? ref.data : {},
                },
          );
        }
      } catch (e) {
        if (active) {
          setError(explain(e));
          setLoaded(null);
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [source, revision]);
  return (
    <div className="dynamic-widget">
      {error ? (
        <Notice error>{error}</Notice>
      ) : loaded ? (
        <WidgetBoundary key={loaded.fingerprint}>
          <WidgetBody {...loaded} />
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
    return { error: explain(e) };
  }
  render() {
    return this.state.error ? (
      <Notice error>{this.state.error}</Notice>
    ) : (
      this.props.children
    );
  }
}
function WidgetBody({
  def,
  wasm,
  params,
}: {
  def: Definition;
  wasm?: Uint8Array;
  params: Reply;
}) {
  let validated: ReturnType<typeof validate>;
  try {
    validated = validate(def, params);
  } catch (e) {
    return <Notice error>{explain(e)}</Notice>;
  }
  return <WidgetEngine def={def} wasm={wasm} validated={validated} />;
}
function WidgetEngine({
  def,
  wasm,
  validated,
}: {
  def: Definition;
  wasm?: Uint8Array;
  validated: ReturnType<typeof validate>;
}) {
  const [state, setState] = useState<State>(validated.state),
    [outputs, setOutputs] = useState<number[]>([]),
    [frames, setFrames] = useState<Map<string, FramebufferImage>>(new Map()),
    [viewContents, setViewContents] = useState<
      Map<string, ReturnType<typeof parseView>>
    >(new Map()),
    [error, setError] = useState(""),
    [working, setWorking] = useState(false),
    [generation, setGeneration] = useState(0),
    [stopped, setStopped] = useState(false);
  const latest = useRef(state),
    worker = useRef<Worker | null>(null),
    ready = useRef(false),
    busy = useRef(false),
    pending = useRef<
      {
        values: number[];
        action: number;
        coalesce: boolean;
        changed: Set<string>;
      }[]
    >([]);
  const pump = () => {
    if (
      !worker.current ||
      !ready.current ||
      busy.current ||
      !pending.current.length
    )
      return;
    const q = pending.current.shift()!;
    busy.current = true;
    setWorking(true);
    worker.current.postMessage({
      op: "compute",
      values: def.version === 2 ? [...q.values, q.action] : q.values,
    });
  };
  const compute = (
    s: State,
    action = 0,
    coalesce = action === 0,
    changed: string[] = [],
  ) => {
    if (!wasm || !worker.current) return;
    const q = {
      values: validated.keys.map((k) => s[k]),
      action,
      coalesce,
      changed: new Set(changed),
    };
    const prev = pending.current.at(-1);
    // Only successive continuous inputs can be coalesced. Button presses
    // and pointer down/up/cancel transitions are discrete invocations.
    if (coalesce && prev?.coalesce && action === prev.action) {
      q.changed = new Set([...prev.changed, ...q.changed]);
      pending.current[pending.current.length - 1] = q;
    } else pending.current.push(q);
    pump();
  };
  const update: UpdateWidgetState = (
    patch,
    action = 0,
    coalesce = action === 0,
  ) => {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setState(next);
    compute(next, action, coalesce, Object.keys(patch));
  };
  useEffect(() => {
    if (!wasm) return;
    const w = new Worker("/widget-worker.js");
    worker.current = w;
    ready.current = false;
    busy.current = false;
    pending.current = [];
    setError("");
    setStopped(false);
    setWorking(true);
    setFrames(new Map());
    setViewContents(new Map());
    // Queue the initial frame before accepting any user inputs.
    compute(latest.current, 0, false);
    w.onmessage = (e) => {
      if (worker.current !== w) return;
      if (e.data.error) {
        setError(String(e.data.error));
        w.terminate();
        worker.current = null;
        setWorking(false);
        return;
      }
      if (e.data.ready) {
        ready.current = true;
        pump();
        return;
      }
      // Dynamic views are data only. Validate before constructing React nodes.
      try {
        const views = new Map<string, ReturnType<typeof parseView>>();
        for (const v of e.data.views ?? []) {
          if (
            !validated.views.some((descriptor) => descriptor.id === v.id) ||
            views.has(v.id)
          )
            throw new Error("viewのIDが不正である。");
          views.set(v.id, parseView(v.content));
        }
        if (views.size !== validated.views.length)
          throw new Error("viewの出力が不足している。");
        setViewContents(views);
      } catch (err) {
        setError(explain(err));
        w.terminate();
        worker.current = null;
        setWorking(false);
        return;
      }
      const result = Array.isArray(e.data.result)
        ? e.data.result
        : [e.data.result];
      setOutputs(result);
      setFrames(
        new Map(
          ((e.data.frames as FramebufferImage[]) ?? []).map((frame) => [
            frame.id,
            frame,
          ]),
        ),
      );
      if (def.version === 2) {
        const patch: State = Object.create(null);
        def.writeback?.forEach((k, i) => {
          if (finite(result[i])) patch[k] = result[i];
        });
        // Advance the queued invocations with the calculation's state
        // changes, without overwriting explicit input that happened later.
        // This matters when a pointer moves while a frame is being drawn.
        const carry: State = { ...patch };
        pending.current = pending.current.map((q) => {
          for (const k of q.changed) delete carry[k];
          return {
            ...q,
            values: validated.keys.map((k, i) =>
              Object.hasOwn(carry, k) ? carry[k] : q.values[i],
            ),
          };
        });
        const next = { ...latest.current, ...carry };
        latest.current = next;
        setState(next);
      }
      busy.current = false;
      setWorking(false);
      pump();
    };
    w.onerror = () => {
      if (worker.current !== w) return;
      setError("WASMの実行に失敗した。");
      setWorking(false);
      w.terminate();
      worker.current = null;
    };
    w.postMessage({
      op: "init",
      wasm,
      exportName: typeof def.export === "string" ? def.export : "compute",
      framebuffers: validated.framebuffers,
      views: validated.views,
    });
    return () => {
      w.terminate();
      worker.current = null;
      ready.current = false;
      busy.current = false;
      pending.current = [];
    };
  }, [wasm, generation]);
  const render = (n: NodeDef, key: string): ReactNode => {
    const id = n.id ?? "",
      v = state[id] ?? 0;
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
                      "repeat(" +
                      Math.max(1, Math.trunc(n.columns ?? 3)) +
                      ", minmax(0,1fr))",
                  }
                : undefined
            }
          >
            {n.children?.map((x, i) => render(x, key + "." + i))}
          </div>
        );
      case "text":
        return <p key={key}>{text(n.text)}</p>;
      case "output":
        return (
          <div key={key} className="widget-output">
            <span>{text(n.label)}</span>
            <output>
              {n.ref ? (state[n.ref] ?? "") : (outputs[n.index ?? 0] ?? "")}
            </output>
          </div>
        );
      case "button":
        return (
          <Action
            key={key}
            run={() => compute(latest.current, n.action)}
            disabled={!wasm || working || stopped || !!error}
          >
            {text(n.label)}
          </Action>
        );
      case "checkbox":
        return (
          <Check
            key={key}
            checked={v !== 0}
            onChange={(x) => update({ [id]: Number(x) })}
          >
            {text(n.label)}
          </Check>
        );
      case "number":
      case "range":
        return (
          <label key={key} className="field">
            {text(n.label)}
            <input
              type={n.type}
              value={v}
              min={n.min}
              max={n.max}
              step={n.step ?? "any"}
              onChange={(e) => {
                const x = e.target.valueAsNumber;
                if (finite(x)) update({ [id]: x });
              }}
            />
            {n.type === "range" && <output>{v}</output>}
          </label>
        );
      case "color":
        return (
          <label key={key} className="field">
            {text(n.label)}
            <input
              type="color"
              value={
                "#" +
                Math.max(0, Math.min(0xffffff, Math.round(v)))
                  .toString(16)
                  .padStart(6, "0")
              }
              onChange={(e) =>
                update({ [id]: parseInt(e.target.value.slice(1), 16) })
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
            descriptor={validated.framebuffers.find((f) => f.id === id)!}
            pointer={n.pointer}
            frame={frames.get(id)}
            label={n.label}
            change={update}
          />
        );
      case "view": {
        const content = validated.staticViews.get(n) ?? viewContents.get(id);
        return content ? (
          <WidgetView
            key={key}
            content={content}
            disabled={!wasm || working || stopped || !!error}
            run={(action) => compute(latest.current, action, false)}
          />
        ) : (
          <small key={key}>表示を待機中</small>
        );
      }
      default:
        return null;
    }
  };
  return (
    <>
      {render(validated.tree, "root")}
      {error && <Notice error>{error}</Notice>}
      {wasm && working && (
        <Action
          run={() => {
            worker.current?.terminate();
            worker.current = null;
            ready.current = false;
            busy.current = false;
            pending.current = [];
            setWorking(false);
            setStopped(true);
          }}
        >
          計算を中止
        </Action>
      )}
      {wasm && (stopped || error) && (
        <Action run={() => setGeneration((g) => g + 1)}>再起動</Action>
      )}
    </>
  );
}
function Plot({
  node: n,
  state,
  change,
}: {
  node: NodeDef;
  state: State;
  change: (s: State) => void;
}) {
  const svg = useRef<SVGSVGElement>(null);
  const dragging = useRef<{
    point: { x: Value; y: Value };
    pointerId: number;
  } | null>(null);
  const xmin = finite(n.xMin) ? n.xMin : 0,
    xmax = finite(n.xMax) && n.xMax > xmin ? n.xMax : xmin + 10,
    ymin = finite(n.yMin) ? n.yMin : 0,
    ymax = finite(n.yMax) && n.yMax > ymin ? n.yMax : ymin + 10;
  const X = (x: Value) => 24 + ((value(x, state) - xmin) / (xmax - xmin)) * 352,
    Y = (y: Value) => 220 - ((value(y, state) - ymin) / (ymax - ymin)) * 196;
  const points = (p: { x: Value; y: Value }[]) =>
    p.map((q) => X(q.x) + "," + Y(q.y)).join(" ");
  const move = (event: React.PointerEvent) => {
    const drag = dragging.current,
      matrix = svg.current?.getScreenCTM();
    if (!drag || event.pointerId !== drag.pointerId || !matrix) return;
    const p = drag.point;
    const position = new DOMPoint(event.clientX, event.clientY).matrixTransform(
      matrix.inverse(),
    );
    const x = xmin + ((position.x - 24) / 352) * (xmax - xmin);
    const y = ymin + ((220 - position.y) / 196) * (ymax - ymin);
    const patch: State = Object.create(null);
    if (typeof p.x === "object")
      patch[p.x.ref] = Math.max(xmin, Math.min(xmax, x));
    if (typeof p.y === "object")
      patch[p.y.ref] = Math.max(ymin, Math.min(ymax, y));
    if (Object.keys(patch).length) change(patch);
  };
  const finish = (event: React.PointerEvent) => {
    if (dragging.current?.pointerId === event.pointerId)
      dragging.current = null;
  };
  return (
    <figure className="widget-plot">
      <figcaption>{n.label}</figcaption>
      <svg
        ref={svg}
        viewBox="0 0 400 244"
        role="img"
        aria-label={n.label ?? "グラフ"}
        onPointerMove={move}
        onPointerUp={finish}
        onPointerCancel={finish}
        onLostPointerCapture={finish}
      >
        <path
          d="M24 24 V220 H376"
          fill="none"
          stroke="currentColor"
          strokeOpacity=".45"
        />
        <text x="24" y="236" fontSize="10">
          {xmin}
        </text>
        <text x="370" y="236" fontSize="10">
          {xmax}
        </text>
        <text x="4" y="25" fontSize="10">
          {ymax}
        </text>
        {(n.series ?? []).map((s, i) => (
          <polyline
            key={i}
            points={points(s.points)}
            stroke={color(s.color)}
            strokeWidth="2"
            fill="none"
          />
        ))}
        {(n.shapes ?? []).map((s, i) => (
          <g key={i}>
            {s.type === "polygon" ? (
              <polygon
                points={points(s.points)}
                fill={color(s.color)}
                fillOpacity=".17"
                stroke={color(s.color)}
                strokeWidth="2"
              />
            ) : s.type === "line" ? (
              <polyline
                points={points(s.points)}
                stroke={color(s.color)}
                fill="none"
              />
            ) : null}
            {(s.type === "points" || s.draggable) &&
              s.points.map((p, j) => (
                <circle
                  key={j}
                  cx={X(p.x)}
                  cy={Y(p.y)}
                  r={s.draggable ? 7 : 3}
                  fill={color(s.color)}
                  className={s.draggable ? "draggable" : ""}
                  onPointerDown={
                    s.draggable
                      ? (e) => {
                          if (dragging.current || e.button !== 0) return;
                          e.currentTarget.setPointerCapture(e.pointerId);
                          dragging.current = {
                            point: p,
                            pointerId: e.pointerId,
                          };
                        }
                      : undefined
                  }
                />
              ))}
          </g>
        ))}
      </svg>
    </figure>
  );
}

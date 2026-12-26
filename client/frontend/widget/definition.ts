// The only parser for outer widget definitions. Return new, closed data
// objects; renderers never receive the raw JSON or a host capability.
import {
  descriptors,
  finite,
  frameDescriptor,
  object,
  positive,
  viewDescriptor,
  type FramebufferDescriptor,
  type Outputs,
  type ViewDescriptor,
} from "./protocol";
import { parseView, type ViewNode } from "./view-data";
export type State = Record<string, number>;
export type UpdateWidgetState = (
  patch: State,
  action?: number,
  coalesce?: boolean,
) => void;
export type Value = number | { ref: string };
export type NumberFormat =
  { mode: "f" | "e" | "g" | "%"; digits: number } | { mode: "d" | "x" | "X" };
export type Point = { x: Value; y: Value };
export type FramebufferPointer = { x: string; y: string; pressed?: string };
export type PlotNode = {
  type: "graph" | "canvas";
  label: string;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  series: { points: Point[]; color?: string }[];
  shapes: {
    type: "polygon" | "points" | "line";
    points: Point[];
    color?: string;
    draggable: boolean;
  }[];
};
export type Node =
  | { type: "column" | "row" | "grid"; children: Node[]; columns: number }
  | { type: "text"; text: string }
  | {
      type: "output";
      label: string;
      ref?: string;
      index: number;
      format?: NumberFormat;
    }
  | {
      type: "number" | "range" | "checkbox" | "color";
      id: string;
      label: string;
      min?: number;
      max?: number;
      step?: number;
      format?: NumberFormat;
    }
  | { type: "button"; label: string; action: number }
  | PlotNode
  | {
      type: "framebuffer";
      descriptor: FramebufferDescriptor;
      pointer?: FramebufferPointer;
      label?: string;
    }
  | {
      type: "view";
      source:
        { type: "literal"; content: ViewNode } | { type: "memory"; id: string };
    };
export type WidgetDefinition = Outputs & {
  tree: Node;
  state: State;
  keys: string[];
  writeback: string[];
  version: 1 | 2;
  exportName: string;
};

function record(v: unknown): Record<string, unknown> {
  if (!object(v)) throw new Error("ウィジェットの定義が不正である。");
  return v;
}
function array(v: unknown): unknown[] {
  if (!Array.isArray(v)) throw new Error("ウィジェットの配列が不正である。");
  return v;
}
function only(v: Record<string, unknown>, keys: string[]) {
  if (Object.keys(v).some((k) => !keys.includes(k)))
    throw new Error("ウィジェットに未対応の属性がある。");
}
function str(v: unknown): string {
  if (typeof v !== "string")
    throw new Error("ウィジェットの文字列が不正である。");
  return v;
}
function id(v: unknown): string {
  const s = str(v);
  if (!s) throw new Error("ウィジェットのIDが空である。");
  return s;
}
function num(v: unknown): number {
  if (!finite(v)) throw new Error("ウィジェットの数値が不正である。");
  return v;
}
function optionalNumber(v: unknown): number | undefined {
  return v === undefined ? undefined : num(v);
}
function numberFormat(v: unknown): NumberFormat | undefined {
  if (v === undefined) return undefined;
  if (v === "d" || v === "x" || v === "X") return { mode: v };
  const match = typeof v === "string" && /^\.(\d+)([feg%])$/.exec(v);
  if (match) {
    const digits = Number(match[1]);
    const mode = match[2] as "f" | "e" | "g" | "%";
    // Native Number formatting accepts up to 100 digits; precision starts at 1.
    if (
      Number.isInteger(digits) &&
      digits >= (mode === "g" ? 1 : 0) &&
      digits <= 100
    )
      return { mode, digits };
  }
  throw new Error("数値の表示書式が不正である。");
}
function color(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || !/^#[0-9a-f]{6}$/i.test(v))
    throw new Error("図形の色が不正である。");
  return v;
}
function boolean(v: unknown): boolean {
  if (v === undefined) return false;
  if (typeof v !== "boolean")
    throw new Error("ウィジェットの真偽値が不正である。");
  return v;
}

export function parseDefinition(
  raw: unknown,
  params: unknown,
  hasWasm: boolean,
): WidgetDefinition {
  const d = record(raw);
  only(d, [
    "version",
    "state",
    "layout",
    "widgets",
    "wasm",
    "export",
    "writeback",
  ]);
  if (d.version !== undefined && d.version !== 1 && d.version !== 2)
    throw new Error("未対応のウィジェットversion");
  const version = d.version === 2 ? 2 : 1;
  const exportName = d.export === undefined ? "compute" : id(d.export);
  const overrides = object(params) ? params : {};
  const state: State = Object.create(null);
  const keys: string[] = [],
    inputs: string[] = [];
  const framebuffers: FramebufferDescriptor[] = [],
    views: ViewDescriptor[] = [];
  const refs: string[] = [];
  function declare(name: string, v: unknown) {
    if (Object.hasOwn(state, name))
      throw new Error("stateのIDが重複している。");
    const initial = num(v);
    state[name] =
      Object.hasOwn(overrides, name) && finite(overrides[name])
        ? overrides[name]
        : initial;
    keys.push(name);
  }
  for (const v of array(d.state ?? [])) {
    const entry = record(v);
    only(entry, ["id", "value"]);
    declare(id(entry.id), entry.value);
  }
  function ref(v: unknown) {
    const name = id(v);
    refs.push(name);
    return name;
  }
  function pointValue(v: unknown): Value {
    if (finite(v)) return v;
    const r = record(v);
    only(r, ["ref"]);
    return { ref: ref(r.ref) };
  }
  function points(v: unknown): Point[] {
    return array(v).map((value) => {
      const p = record(value);
      only(p, ["x", "y"]);
      return { x: pointValue(p.x), y: pointValue(p.y) };
    });
  }
  let ordinal = 0,
    outputIndex = 0;
  function walk(raw: unknown): Node {
    const n = record(raw);
    const label = () => (n.label === undefined ? "" : str(n.label));
    const type = n.type;
    switch (type) {
      case "column":
      case "row":
      case "grid": {
        only(n, ["type", "children", ...(type === "grid" ? ["columns"] : [])]);
        const columns = n.columns ?? 3;
        if (!positive(columns)) throw new Error("gridの列数が不正である。");
        return { type, columns, children: array(n.children).map(walk) };
      }
      case "text":
        only(n, ["type", "text"]);
        return { type, text: str(n.text) };
      case "output": {
        only(n, ["type", "label", "ref", "index", "format"]);
        const index = n.index ?? outputIndex++;
        if (
          typeof index !== "number" ||
          !Number.isSafeInteger(index) ||
          index < 0
        )
          throw new Error("outputのindexが不正である。");
        return {
          type,
          label: label(),
          index,
          ref: n.ref === undefined ? undefined : ref(n.ref),
          format: numberFormat(n.format),
        };
      }
      case "number":
      case "range":
      case "checkbox":
      case "color": {
        only(n, [
          "type",
          "id",
          "label",
          "value",
          "min",
          "max",
          "step",
          ...(type === "range" ? ["format"] : []),
        ]);
        const name = n.id === undefined ? "input" + ordinal++ : id(n.id);
        if (!Object.hasOwn(state, name)) declare(name, n.value);
        else if (n.value !== undefined) num(n.value);
        if (!inputs.includes(name)) inputs.push(name);
        const min = optionalNumber(n.min),
          max = optionalNumber(n.max),
          step = optionalNumber(n.step);
        if (
          (min !== undefined && max !== undefined && max < min) ||
          (step !== undefined && step <= 0) ||
          (type === "range" &&
            (min === undefined || max === undefined || step === undefined))
        )
          throw new Error("入力範囲が不正である。");
        return {
          type,
          id: name,
          label: label(),
          min,
          max,
          step,
          format: numberFormat(n.format),
        };
      }
      case "button": {
        only(n, ["type", "label", "action"]);
        const action = num(n.action);
        if (action === 0)
          throw new Error("buttonには0以外のactionを指定する。");
        return { type, label: label(), action };
      }
      case "framebuffer": {
        only(n, [
          "type",
          "id",
          "width",
          "height",
          "offset",
          "label",
          "pointer",
        ]);
        if (version !== 2 || !hasWasm)
          throw new Error("framebufferにはversion 2とWASMが必要である。");
        const descriptor = frameDescriptor({
          id: n.id,
          width: n.width,
          height: n.height,
          offset: n.offset ?? 0,
        });
        framebuffers.push(descriptor);
        let pointer: FramebufferPointer | undefined;
        if (n.pointer !== undefined) {
          const p = record(n.pointer);
          only(p, ["x", "y", "pressed"]);
          const x = ref(p.x),
            y = ref(p.y),
            pressed = p.pressed === undefined ? undefined : ref(p.pressed);
          if (
            new Set(pressed === undefined ? [x, y] : [x, y, pressed]).size !==
            (pressed === undefined ? 2 : 3)
          )
            throw new Error("pointerには異なるstate IDを指定する。");
          pointer = { x, y, pressed };
        }
        return {
          type,
          descriptor,
          pointer,
          label: n.label === undefined ? undefined : label(),
        };
      }
      case "view": {
        if (version !== 2) throw new Error("viewにはversion 2が必要である。");
        if (n.content !== undefined) {
          only(n, ["type", "content"]);
          return {
            type,
            source: { type: "literal", content: parseView(n.content) },
          };
        }
        only(n, ["type", "id", "offset", "length"]);
        if (!hasWasm) throw new Error("メモリviewにはWASMが必要である。");
        const descriptor = viewDescriptor({
          id: n.id,
          offset: n.offset ?? 0,
          length: n.length,
        });
        views.push(descriptor);
        return { type, source: { type: "memory", id: descriptor.id } };
      }
      case "graph":
      case "canvas": {
        only(n, [
          "type",
          "label",
          "xMin",
          "xMax",
          "yMin",
          "yMax",
          "series",
          "shapes",
        ]);
        const xMin = optionalNumber(n.xMin) ?? 0,
          yMin = optionalNumber(n.yMin) ?? 0;
        const xMax = optionalNumber(n.xMax) ?? xMin + 10,
          yMax = optionalNumber(n.yMax) ?? yMin + 10;
        if (!finite(xMax) || !finite(yMax) || xMax <= xMin || yMax <= yMin)
          throw new Error("図形の座標範囲が不正である。");
        return {
          type,
          label: label(),
          xMin,
          xMax,
          yMin,
          yMax,
          series: array(n.series ?? []).map((v) => {
            const s = record(v);
            only(s, ["points", "color"]);
            return { points: points(s.points), color: color(s.color) };
          }),
          shapes: array(n.shapes ?? []).map((v) => {
            const s = record(v);
            only(s, ["type", "points", "color", "draggable"]);
            if (
              s.type !== "polygon" &&
              s.type !== "points" &&
              s.type !== "line"
            )
              throw new Error("図形の種類が不正である。");
            return {
              type: s.type,
              points: points(s.points),
              color: color(s.color),
              draggable: boolean(s.draggable),
            };
          }),
        };
      }
      default:
        throw new Error("未対応のウィジェット");
    }
  }
  if (d.layout !== undefined && d.widgets !== undefined)
    throw new Error("layoutとwidgetsは併用できない。");
  const tree = walk(d.layout ?? { type: "column", children: d.widgets ?? [] });
  const writeback = version === 2 ? array(d.writeback ?? []).map(ref) : [];
  if (refs.some((name) => !Object.hasOwn(state, name)))
    throw new Error("未定義のstate IDがある。");
  return {
    tree,
    state,
    keys: version === 2 ? keys : inputs,
    writeback,
    version,
    exportName,
    ...descriptors(framebuffers, views),
  };
}

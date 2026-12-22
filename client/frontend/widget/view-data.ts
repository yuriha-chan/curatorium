export type Presentation = {
  color?: string;
  background?: string;
  borderColor?: string;
  weight?: "normal" | "bold";
  font?: "body" | "mono";
  size?: "small" | "normal" | "large";
  align?: "start" | "center" | "end";
  italic?: boolean;
  padding?: "none" | "small" | "medium";
  gap?: "none" | "small" | "medium";
};
export type ViewNode =
  | { type: "text"; text: string; style?: Presentation }
  | {
      type: "button";
      label: string;
      action: number;
      disabled?: boolean;
      style?: Presentation;
    }
  | {
      type: "column" | "row" | "grid" | "inline";
      children: ViewNode[];
      columns?: number;
      style?: Presentation;
    };

const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const color = (v: unknown): v is string =>
  typeof v === "string" && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(v);
function keys(v: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(v).some((k) => !allowed.includes(k)))
    throw new Error("viewに未対応の属性がある。");
}
function choice<T extends string>(v: unknown, choices: readonly T[]): v is T {
  return choices.some((c) => c === v);
}
function presentation(v: unknown): Presentation | undefined {
  if (v === undefined) return;
  if (!object(v)) throw new Error("viewのstyleが不正である。");
  keys(v, [
    "color",
    "background",
    "borderColor",
    "weight",
    "font",
    "size",
    "align",
    "italic",
    "padding",
    "gap",
  ]);
  const s: Presentation = {};
  for (const k of ["color", "background", "borderColor"] as const) {
    if (v[k] === undefined) continue;
    if (!color(v[k]))
      throw new Error("viewの色はRGB/RGBAの16進表記で指定する。");
    s[k] = v[k];
  }
  const enums = {
    weight: ["normal", "bold"],
    font: ["body", "mono"],
    size: ["small", "normal", "large"],
    align: ["start", "center", "end"],
    padding: ["none", "small", "medium"],
    gap: ["none", "small", "medium"],
  } as const;
  // Copy only the explicitly supported values; do not pass raw style objects to React.
  for (const k of Object.keys(enums) as (keyof typeof enums)[]) {
    const value = v[k];
    if (value === undefined) continue;
    if (!choice(value, enums[k] as readonly string[]))
      throw new Error("viewのstyle値が不正である。");
    Object.assign(s, { [k]: value });
  }
  if (v.italic !== undefined) {
    if (typeof v.italic !== "boolean")
      throw new Error("viewのitalicが不正である。");
    s.italic = v.italic;
  }
  return s;
}

export function parseView(v: unknown): ViewNode {
  if (!object(v)) throw new Error("viewのノードが不正である。");
  const style = presentation(v.style);
  switch (v.type) {
    case "text":
      keys(v, ["type", "text", "style"]);
      if (typeof v.text !== "string")
        throw new Error("viewのtextが不正である。");
      return { type: "text", text: v.text, style };
    case "button":
      keys(v, ["type", "label", "action", "disabled", "style"]);
      if (
        typeof v.label !== "string" ||
        typeof v.action !== "number" ||
        !Number.isFinite(v.action) ||
        v.action === 0 ||
        (v.disabled !== undefined && typeof v.disabled !== "boolean")
      )
        throw new Error("viewのbuttonが不正である。");
      return {
        type: "button",
        label: v.label,
        action: v.action,
        disabled: v.disabled,
        style,
      };
    case "row":
    case "column":
    case "inline":
    case "grid": {
      keys(v, [
        "type",
        "children",
        "style",
        ...(v.type === "grid" ? ["columns"] : []),
      ]);
      if (!Array.isArray(v.children))
        throw new Error("viewのchildrenが必要である。");
      if (
        v.columns !== undefined &&
        (typeof v.columns !== "number" ||
          !Number.isSafeInteger(v.columns) ||
          v.columns <= 0)
      )
        throw new Error("viewのcolumnsは正の整数である。");
      const children = v.children.map(parseView);
      if (
        v.type === "inline" &&
        children.some((n) => n.type !== "text" && n.type !== "inline")
      )
        throw new Error("inlineにはtextまたはinlineを指定する。");
      return { type: v.type, children, columns: v.columns, style };
    }
    default:
      throw new Error("viewに未対応のノードがある。");
  }
}

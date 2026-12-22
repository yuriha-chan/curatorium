// Sole authenticated capability of widget loading: read two explicitly
// referenced /shared files. Never accepts a path or operation from a Worker.
import { readShared } from "./api";
import { object } from "./widget/protocol";
import { parseDefinition, type WidgetDefinition } from "./widget/definition";

export type LoadedWidget = {
  fingerprint: string;
  definition: WidgetDefinition;
  wasm?: Uint8Array;
};
export function sharedPath(p: unknown): p is string {
  return (
    typeof p === "string" &&
    p.startsWith("/shared/") &&
    p
      .slice(8)
      .split("/")
      .every((x) => x !== "" && x !== "." && x !== ".." && !x.includes("\0"))
  );
}
export async function loadWidget(source: string): Promise<LoadedWidget> {
  const ref: unknown = JSON.parse(source);
  if (!object(ref) || !sharedPath(ref.path))
    throw new Error("共有領域の定義を指定する。");
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(
    await readShared(ref.path),
  );
  const def: unknown = JSON.parse(raw);
  if (!object(def)) throw new Error("定義が不正である。");
  const path = def.wasm;
  if (path !== undefined && !sharedPath(path))
    throw new Error("WASMは共有領域を指定する。");
  const definition = parseDefinition(def, ref.data, path !== undefined);
  const wasm = path === undefined ? undefined : await readShared(path);
  const digest = wasm
    ? Array.from(
        new Uint8Array(
          await crypto.subtle.digest("SHA-256", new Uint8Array(wasm)),
        ),
      ).join(",")
    : "";
  return { definition, wasm, fingerprint: raw + ":" + digest + ":" + source };
}

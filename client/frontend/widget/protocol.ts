// Closed Worker protocol. No host calls, URLs, paths, arbitrary event payloads,
// credentials, or renderer callbacks cross this boundary.
import { parseView, type ViewNode } from "./view-data";
export type MemoryLocation = number | string;
export type FramebufferDescriptor = {
  id: string;
  width: number;
  height: number;
  offset: MemoryLocation;
};
export type ViewDescriptor = {
  id: string;
  offset: MemoryLocation;
  length: MemoryLocation;
};
export type FramebufferImage = {
  id: string;
  width: number;
  height: number;
  pixels: ArrayBuffer;
};
export type Outputs = {
  framebuffers: FramebufferDescriptor[];
  views: ViewDescriptor[];
};
export type WorkerRequest =
  | ({ op: "init"; wasm: Uint8Array; exportName: string } & Outputs)
  | { op: "compute"; values: number[] };
export type WorkerReply =
  | { ready: true }
  | { error: string }
  | {
      result: number[];
      frames: FramebufferImage[];
      views: { id: string; content: unknown }[];
    };
export type Result = {
  result: number[];
  frames: Map<string, FramebufferImage>;
  views: Map<string, ViewNode>;
};
export type CheckedReply =
  | { type: "ready" }
  | { type: "error"; message: string }
  | ({ type: "result" } & Result);

export const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
export const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
export const location = (v: unknown): v is MemoryLocation =>
  (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) ||
  (typeof v === "string" && v.length > 0);
export const positive = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;
export const dimensions = (width: unknown, height: unknown): boolean =>
  positive(width) &&
  positive(height) &&
  Number.isSafeInteger(width * height * 4);
export const errorMessage = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

export function frameDescriptor(v: unknown): FramebufferDescriptor {
  if (
    !object(v) ||
    typeof v.id !== "string" ||
    !v.id ||
    !positive(v.width) ||
    !positive(v.height) ||
    !dimensions(v.width, v.height) ||
    !location(v.offset)
  )
    throw new Error("Invalid framebuffer descriptor");
  return { id: v.id, width: v.width, height: v.height, offset: v.offset };
}
export function viewDescriptor(v: unknown): ViewDescriptor {
  if (
    !object(v) ||
    typeof v.id !== "string" ||
    !v.id ||
    !location(v.offset) ||
    !location(v.length)
  )
    throw new Error("Invalid view descriptor");
  return { id: v.id, offset: v.offset, length: v.length };
}
function unique<T extends { id: string }>(
  values: unknown,
  parse: (v: unknown) => T,
): T[] {
  if (!Array.isArray(values)) throw new Error("Invalid output descriptors");
  const items = values.map(parse);
  if (new Set(items.map((v) => v.id)).size !== items.length)
    throw new Error("Duplicate output ID");
  return items;
}
export function descriptors(frames: unknown, views: unknown): Outputs {
  return {
    framebuffers: unique(frames, frameDescriptor),
    views: unique(views, viewDescriptor),
  };
}

// Worker output is validated before it is made available to any renderer.
// Reconstruct concrete values instead of forwarding objects from messages.
export function checkReply(raw: unknown, expected: Outputs): CheckedReply {
  if (!object(raw)) throw new Error("WASMの応答が不正である。");
  if (raw.ready === true && Object.keys(raw).length === 1)
    return { type: "ready" };
  if (typeof raw.error === "string" && Object.keys(raw).length === 1)
    return { type: "error", message: raw.error };
  if (
    Object.keys(raw).length !== 3 ||
    !Array.isArray(raw.result) ||
    !raw.result.every(finite) ||
    !Array.isArray(raw.frames) ||
    !Array.isArray(raw.views)
  )
    throw new Error("WASMの応答が不正である。");
  const frames = new Map<string, FramebufferImage>();
  const views = new Map<string, ViewNode>();
  for (const frame of raw.frames) {
    if (!object(frame) || typeof frame.id !== "string" || frames.has(frame.id))
      throw new Error("画素バッファのIDが不正である。");
    const d = expected.framebuffers.find((f) => f.id === frame.id);
    if (
      !d ||
      frame.width !== d.width ||
      frame.height !== d.height ||
      !(frame.pixels instanceof ArrayBuffer) ||
      frame.pixels.byteLength !== d.width * d.height * 4
    )
      throw new Error("画素バッファが不正である。");
    frames.set(d.id, {
      id: d.id,
      width: d.width,
      height: d.height,
      pixels: frame.pixels,
    });
  }
  for (const v of raw.views) {
    if (
      !object(v) ||
      typeof v.id !== "string" ||
      views.has(v.id) ||
      !expected.views.some((d) => d.id === v.id)
    )
      throw new Error("viewのIDが不正である。");
    views.set(v.id, parseView(v.content));
  }
  if (
    frames.size !== expected.framebuffers.length ||
    views.size !== expected.views.length
  )
    throw new Error("WASMの出力が不足している。");
  return { type: "result", result: raw.result, frames, views };
}

export function checkRequest(raw: unknown): WorkerRequest {
  if (!object(raw)) throw new Error("Invalid worker request");
  if (
    raw.op === "init" &&
    raw.wasm instanceof Uint8Array &&
    typeof raw.exportName === "string" &&
    raw.exportName
  ) {
    return {
      op: "init",
      wasm: raw.wasm,
      exportName: raw.exportName,
      ...descriptors(raw.framebuffers, raw.views),
    };
  }
  if (
    raw.op === "compute" &&
    Array.isArray(raw.values) &&
    raw.values.every(finite)
  )
    return { op: "compute", values: raw.values };
  throw new Error("Invalid worker request");
}

// The executable WASM boundary: no imports are supplied, no memory or
// browser objects are exposed. Only the typed Worker protocol leaves here.
import {
  checkRequest,
  errorMessage,
  finite,
  type FramebufferDescriptor,
  type FramebufferImage,
  type MemoryLocation,
  type ViewDescriptor,
  type WorkerReply,
} from "./protocol";

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<unknown>) => Promise<void>) | null;
  postMessage: (message: WorkerReply, transfer?: Transferable[]) => void;
};
let instance: WebAssembly.Instance | undefined;
let compute: ((...args: number[]) => unknown) | undefined;
let framebuffers: FramebufferDescriptor[] = [];
let views: ViewDescriptor[] = [];
let initialized = false;
function resolveLocation(value: MemoryLocation, label: string): unknown {
  if (typeof value !== "string") return value;
  const exports = instance!.exports;
  if (!Object.hasOwn(exports, value))
    throw new Error(label + " export not found");
  const exported = exports[value];
  if (typeof exported === "function") return exported();
  if (exported instanceof WebAssembly.Global) return exported.value;
  throw new Error(label + " export must be a function or global");
}
function memoryRange(
  offset: unknown,
  length: unknown,
  label: string,
): Uint8Array<ArrayBuffer> {
  const memory = instance!.exports.memory;
  if (!(memory instanceof WebAssembly.Memory))
    throw new Error(label + " requires an exported memory");
  const buffer = memory.buffer;
  if (
    !finite(offset) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !finite(length) ||
    !Number.isSafeInteger(length) ||
    length < 0 ||
    length > buffer.byteLength ||
    offset > buffer.byteLength - length
  )
    throw new Error(label + " is outside exported memory");
  return new Uint8Array(buffer, offset, length);
}
function readFramebuffer(d: FramebufferDescriptor): FramebufferImage {
  const { id, width, height, offset } = d;
  // Transfer an independent copy, never the memory of the WASM instance.
  const pixels = memoryRange(
    resolveLocation(offset, "Framebuffer offset"),
    width * height * 4,
    "Framebuffer",
  ).slice().buffer;
  return { id, width, height, pixels };
}
function readView(d: ViewDescriptor): { id: string; content: unknown } {
  const bytes = memoryRange(
    resolveLocation(d.offset, "View offset"),
    resolveLocation(d.length, "View length"),
    "View",
  );
  return {
    id: d.id,
    content: JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    ),
  };
}
scope.onmessage = async ({ data }) => {
  try {
    const request = checkRequest(data);
    if (request.op === "init") {
      if (initialized) throw new Error("Worker already initialized");
      initialized = true;
      const module = await WebAssembly.compile(new Uint8Array(request.wasm));
      if (WebAssembly.Module.imports(module).length !== 0)
        throw new Error("WASM imports are not available");
      instance = await WebAssembly.instantiate(module, {});
      const exported = instance.exports[request.exportName];
      if (typeof exported !== "function")
        throw new Error("WASM export not found");
      compute = (...args) => exported(...args);
      framebuffers = request.framebuffers;
      views = request.views;
      if (
        (framebuffers.length || views.length) &&
        !(instance.exports.memory instanceof WebAssembly.Memory)
      )
        throw new Error("Structured output requires an exported memory");
      scope.postMessage({ ready: true });
    } else {
      if (!compute) throw new Error("Worker not ready");
      const result = compute(...request.values);
      const values =
        result === undefined && (framebuffers.length || views.length)
          ? []
          : Array.isArray(result)
            ? result
            : [result];
      if (!values.every(finite))
        throw new Error("WASM must return numeric output");
      const frames = framebuffers.map(readFramebuffer);
      scope.postMessage(
        { result: values, frames, views: views.map(readView) },
        frames.map((f) => f.pixels),
      );
    }
  } catch (err) {
    scope.postMessage({ error: errorMessage(err) });
  }
};

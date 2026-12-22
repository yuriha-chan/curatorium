let compute, exports, framebuffers = [], views = [];

function location(value) {
  return (Number.isSafeInteger(value) && value >= 0) ||
    (typeof value === "string" && value.length > 0);
}

function framebufferDescriptors(value) {
  if (!Array.isArray(value)) throw new Error("Invalid framebuffers");
  const ids = new Set();
  return value.map(({id, width, height, offset}) => {
    const length = width * height * 4;
    if (typeof id !== "string" || !id || ids.has(id) ||
        !Number.isSafeInteger(width) || width <= 0 ||
        !Number.isSafeInteger(height) || height <= 0 ||
        !Number.isSafeInteger(length) || !location(offset)) {
      throw new Error("Invalid framebuffer descriptor");
    }
    ids.add(id);
    return {id, width, height, offset, length};
  });
}

function viewDescriptors(value) {
  if (!Array.isArray(value)) throw new Error("Invalid views");
  const ids = new Set();
  return value.map(({id, offset, length}) => {
    if (typeof id !== "string" || !id || ids.has(id) ||
        !location(offset) || !location(length))
      throw new Error("Invalid view descriptor");
    ids.add(id);
    return {id, offset, length};
  });
}

function resolveLocation(value, label) {
  if (typeof value !== "string") return value;
  if (!Object.hasOwn(exports, value)) throw new Error(label + " export not found");
  const exported = exports[value];
  if (typeof exported === "function") return exported();
  if (exported instanceof WebAssembly.Global) return exported.value;
  throw new Error(label + " export must be a function or global");
}

function memoryRange(offset, length, label) {
  const memory = exports.memory;
  if (!(memory instanceof WebAssembly.Memory))
    throw new Error(label + " requires an exported memory");
  const buffer = memory.buffer;
  // Check using subtraction, before constructing a typed array or copying.
  if (!Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(length) || length < 0 ||
      length > buffer.byteLength || offset > buffer.byteLength - length)
    throw new Error(label + " is outside exported memory");
  return new Uint8Array(buffer, offset, length);
}

function readFramebuffer({id, width, height, offset, length}) {
  const address = resolveLocation(offset, "Framebuffer offset");
  // WASM memory itself never leaves the worker. Transfer only an independent
  // copy of the selected RGBA8 region to the host; transfer detaches the copy.
  const pixels = memoryRange(address, length, "Framebuffer").slice().buffer;
  return {id, width, height, pixels};
}

function readView({id, offset, length}) {
  const address = resolveLocation(offset, "View offset");
  const size = resolveLocation(length, "View length");
  const bytes = memoryRange(address, size, "View");
  // Decode and parse in the worker. The renderer validates the closed set of
  // presentation nodes and attributes before constructing React elements.
  const content = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(bytes));
  return {id, content};
}

self.onmessage = async ({data}) => {
  try {
    if (data.op === "init") {
      const module = await WebAssembly.compile(data.wasm);
      if (WebAssembly.Module.imports(module).length !== 0) throw new Error("WASM imports are not available");
      const instance = await WebAssembly.instantiate(module, {});
      exports = instance.exports;
      compute = exports[data.exportName];
      if (typeof compute !== "function") throw new Error("WASM export not found");
      framebuffers = framebufferDescriptors(data.framebuffers ?? []);
      views = viewDescriptors(data.views ?? []);
      if ((framebuffers.length || views.length) && !(exports.memory instanceof WebAssembly.Memory))
        throw new Error("Structured output requires an exported memory");
      self.postMessage({ready:true});
    } else if (data.op === "compute" && compute) {
      const result = compute(...data.values);
      const valid = v => typeof v === "number" && Number.isFinite(v);
      const values = result === undefined && (framebuffers.length || views.length) ? [] :
        Array.isArray(result) ? result : [result];
      if (!values.every(valid)) throw new Error("WASM must return numeric output");
      const frames = framebuffers.map(readFramebuffer);
      const contents = views.map(readView);
      self.postMessage({result: values, frames, views: contents}, frames.map(frame => frame.pixels));
    }
  } catch (err) {self.postMessage({error:String(err)});}
};

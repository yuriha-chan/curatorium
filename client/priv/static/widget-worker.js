let compute, exports, framebuffers = [];

function framebufferDescriptors(value) {
  if (!Array.isArray(value)) throw new Error("Invalid framebuffers");
  const ids = new Set();
  return value.map(({id, width, height, offset}) => {
    const length = width * height * 4;
    if (typeof id !== "string" || !id || ids.has(id) ||
        !Number.isSafeInteger(width) || width <= 0 ||
        !Number.isSafeInteger(height) || height <= 0 ||
        !Number.isSafeInteger(length) ||
        !((Number.isSafeInteger(offset) && offset >= 0) ||
          (typeof offset === "string" && offset.length > 0))) {
      throw new Error("Invalid framebuffer descriptor");
    }
    ids.add(id);
    return {id, width, height, offset, length};
  });
}

function readFramebuffer({id, width, height, offset, length}) {
  const memory = exports.memory;
  if (!(memory instanceof WebAssembly.Memory))
    throw new Error("Framebuffer requires an exported memory");
  let address = offset;
  if (typeof offset === "string") {
    if (!Object.hasOwn(exports, offset)) throw new Error("Framebuffer offset export not found");
    const exported = exports[offset];
    if (typeof exported === "function") address = exported();
    else if (exported instanceof WebAssembly.Global) address = exported.value;
    else throw new Error("Framebuffer offset export must be a function or global");
  }
  const buffer = memory.buffer;
  // Check using subtraction, before constructing a typed array or copying.
  if (!Number.isSafeInteger(address) || address < 0 ||
      length > buffer.byteLength || address > buffer.byteLength - length)
    throw new Error("Framebuffer is outside exported memory");
  // WASM memory itself never leaves the worker. Transfer only an independent
  // copy of the selected RGBA8 region to the host; transfer detaches the copy.
  const pixels = new Uint8Array(buffer, address, length).slice().buffer;
  return {id, width, height, pixels};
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
      if (framebuffers.length && !(exports.memory instanceof WebAssembly.Memory))
        throw new Error("Framebuffer requires an exported memory");
      self.postMessage({ready:true});
    } else if (data.op === "compute" && compute) {
      const result = compute(...data.values);
      const valid = v => typeof v === "number" && Number.isFinite(v);
      const values = result === undefined && framebuffers.length ? [] :
        Array.isArray(result) ? result : [result];
      if (!values.every(valid)) throw new Error("WASM must return numeric output");
      const frames = framebuffers.map(readFramebuffer);
      self.postMessage({result: values, frames}, frames.map(frame => frame.pixels));
    }
  } catch (err) {self.postMessage({error:String(err)});}
};

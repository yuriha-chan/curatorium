let compute;
self.onmessage = async ({data}) => {
  try {
    if (data.op === "init") {
      const module = await WebAssembly.compile(data.wasm);
      if (WebAssembly.Module.imports(module).length !== 0) throw new Error("WASM imports are not available");
      const instance = await WebAssembly.instantiate(module, {});
      compute = instance.exports[data.exportName];
      if (typeof compute !== "function") throw new Error("WASM export not found");
      self.postMessage({ready:true});
    } else if (data.op === "compute" && compute) {
      const result = compute(...data.values);
      const valid = v => typeof v === "number" && Number.isFinite(v);
      if (!valid(result) && !(Array.isArray(result) && result.every(valid))) throw new Error("WASM must return numeric output");
      self.postMessage({result});
    }
  } catch (err) {self.postMessage({error:String(err)});}
};

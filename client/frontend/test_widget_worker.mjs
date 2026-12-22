import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const script = await readFile(
  new URL("../priv/static/widget-worker.js", import.meta.url),
  "utf8",
);
const wasm = await readFile(
  new URL("./test-fixtures/framebuffer-void.wasm", import.meta.url),
);

async function worker(framebuffers) {
  const messages = [];
  const self = {
    postMessage(message, transfer = []) {
      messages.push(structuredClone(message, { transfer }));
      // postMessage transfers the copies, detaching only the sent ArrayBuffers.
      assert.ok(transfer.every((buffer) => buffer.byteLength === 0));
    },
  };
  vm.runInNewContext(script, { self, WebAssembly });
  await self.onmessage({
    data: { op: "init", wasm, exportName: "compute", framebuffers },
  });
  return { self, messages };
}

test("read a framebuffer at a named offset; void computation and repeated transfers", async () => {
  const { self, messages } = await worker([
    { id: "pixel", width: 1, height: 1, offset: "offset" },
  ]);
  assert.equal(messages[0].ready, true);
  for (let i = 0; i < 2; i++) {
    await self.onmessage({ data: { op: "compute", values: [] } });
    const m = messages.at(-1);
    assert.deepEqual(m.result, []);
    assert.equal(m.frames[0].id, "pixel");
    assert.deepEqual([...new Uint8Array(m.frames[0].pixels)], [3, 2, 1, 255]);
  }
});

test("reject out-of-bounds ranges before copying", async () => {
  const { self, messages } = await worker([
    { id: "bad", width: 2, height: 2, offset: 65532 },
  ]);
  await self.onmessage({ data: { op: "compute", values: [] } });
  assert.match(messages.at(-1).error, /outside exported memory/);
});

test("reject invalid dimensions and unsafe arithmetic", async () => {
  for (const width of [0, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
    const { messages } = await worker([
      { id: "bad", width, height: 2, offset: 0 },
    ]);
    assert.match(messages.at(-1).error, /Invalid framebuffer descriptor/);
  }
});

test("reject missing offset export", async () => {
  const { self, messages } = await worker([
    { id: "bad", width: 1, height: 1, offset: "unknown" },
  ]);
  await self.onmessage({ data: { op: "compute", values: [] } });
  assert.match(messages.at(-1).error, /offset export not found/);
});

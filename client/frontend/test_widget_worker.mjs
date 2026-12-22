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

const novel = await readFile(
  new URL("./test-fixtures/novel.wasm", import.meta.url),
);
async function worker(framebuffers, views = [], module = wasm) {
  const messages = [];
  const self = {
    postMessage(message, transfer = []) {
      messages.push(structuredClone(message, { transfer }));
      // postMessage transfers the copies, detaching only the sent ArrayBuffers.
      assert.ok(transfer.every((buffer) => buffer.byteLength === 0));
    },
  };
  vm.runInNewContext(script, { self, WebAssembly, TextDecoder, Uint8Array });
  await self.onmessage({
    data: {
      op: "init",
      wasm: module,
      exportName: "compute",
      framebuffers,
      views,
    },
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

test("return dynamic view JSON from exported offset and byte length, including UTF-8", async () => {
  const { self, messages } = await worker(
    [],
    [{ id: "scene", offset: "view_offset", length: "view_length" }],
    novel,
  );
  assert.equal(messages[0].ready, true);
  for (const [action, title] of [
    [0, "The crossroads"],
    [1, "Forest"],
    [0, "Forest"],
    [3, "The crossroads"],
    [2, "River"],
  ]) {
    await self.onmessage({ data: { op: "compute", values: [action] } });
    const m = messages.at(-1);
    assert.deepEqual(m.result, []);
    assert.equal(m.views[0].id, "scene");
    assert.equal(m.views[0].content.children[0].text, title);
  }
  assert.equal(
    messages.at(-1).views[0].content.children[1].text,
    "水面に月が映る。",
  );
});

test("reject invalid view ranges, descriptors and missing exports", async () => {
  for (const view of [
    { id: "scene", offset: 65535, length: 2 },
    { id: "scene", offset: 0, length: 65537 },
  ]) {
    const { self, messages } = await worker([], [view], novel);
    await self.onmessage({ data: { op: "compute", values: [0] } });
    assert.match(messages.at(-1).error, /outside exported memory/);
  }
  for (const length of [-1, 1.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    const { messages } = await worker(
      [],
      [{ id: "scene", offset: 0, length }],
      novel,
    );
    assert.match(messages.at(-1).error, /Invalid view descriptor/);
  }
  const { self, messages } = await worker(
    [],
    [{ id: "scene", offset: "view_offset", length: "unknown" }],
    novel,
  );
  await self.onmessage({ data: { op: "compute", values: [0] } });
  assert.match(messages.at(-1).error, /View length export not found/);
});

test("reject invalid JSON and malformed UTF-8 in memory", async () => {
  for (const length of [1, 4]) {
    const { self, messages } = await worker(
      [],
      [{ id: "bad", offset: 4, length }],
    );
    await self.onmessage({ data: { op: "compute", values: [] } });
    assert.equal(typeof messages.at(-1).error, "string");
    assert.equal(messages.at(-1).views, undefined);
  }
});

test("reject every host import before instantiating the WASM", async () => {
  // (module (import "host" "call" (func)))
  const imported = Buffer.from(
    "0061736d01000000010401600000020d0104686f73740463616c6c0000",
    "hex",
  );
  assert.equal(WebAssembly.validate(imported), true);
  const { messages } = await worker([], [], imported);
  assert.match(messages[0].error, /WASM imports are not available/);
});

test("unrecognized requests cannot invoke other operations", async () => {
  const { self, messages } = await worker([], []);
  await self.onmessage({ data: { op: "workspace_put", path: "x", data: "x" } });
  assert.match(messages.at(-1).error, /Invalid worker request/);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { checkWidgetModule } from "./check-widget-deps.mjs";
import { readFile } from "node:fs/promises";

// Use the actual TypeScript boundary, not a second implementation in the tests.
const bundled = await build({
  stdin: {
    contents: `
export {parseDefinition} from "./widget/definition";
export {formatNumber} from "./widget/render/number-format";
export {checkReply,checkRequest} from "./widget/protocol";
export {loadWidget,sharedPath} from "./widget-loader";
export {openWidgetWorker} from "./widget/transport";
`,
    resolveDir: process.cwd(),
  },
  bundle: true,
  format: "esm",
  write: false,
  platform: "node",
});
const {
  parseDefinition,
  formatNumber,
  checkReply,
  checkRequest,
  loadWidget,
  sharedPath,
  openWidgetWorker,
} = await import(
  "data:text/javascript;base64," +
    Buffer.from(bundled.outputFiles[0].text).toString("base64")
);

test("definition parser accepts documented fixtures and does not pass file paths to the runtime", async () => {
  for (const file of ["novel.json", "view-diff.json", "color-picker.json"]) {
    const raw = JSON.parse(
      await readFile(
        new URL("./test-fixtures/" + file, import.meta.url),
        "utf8",
      ),
    );
    const result = parseDefinition(raw, {}, !!raw.wasm);
    assert.equal(result.version, 2);
    assert.equal("wasm" in result, false);
    assert.equal("layout" in result, false);
  }
});
test("outer definitions cannot inject HTML, props, styles, commands or undefined state references", () => {
  for (const layout of [
    { type: "html", html: "<img src=x>" },
    { type: "text", text: { type: "img", src: "/api/admin" } },
    {
      type: "text",
      text: "safe",
      dangerouslySetInnerHTML: { __html: "<img src=x>" },
    },
    { type: "button", label: "OK", action: 2, onClick: "/api/admin" },
    { type: "button", label: "OK", action: "sudo" },
    {
      type: "graph",
      series: [{ points: [{ x: 1, y: 1 }], color: "url(/api/admin)" }],
    },
    { type: "output", ref: "unregistered" },
    {
      type: "view",
      content: {
        type: "text",
        text: "safe",
        style: { background: "url(/api/admin)" },
      },
    },
    {
      type: "view",
      content: { type: "text", text: "safe" },
      offset: 10,
      length: 5,
    },
    {
      type: "framebuffer",
      id: "p",
      width: 1,
      height: 1,
      pointer: { x: "x", y: "y" },
    },
  ])
    assert.throws(() => parseDefinition({ version: 2, layout }, {}, true));
  const d = parseDefinition(
    {
      version: 2,
      state: [{ id: "__proto__", value: 0 }],
      layout: { type: "text", text: "<img src=x>" },
    },
    JSON.parse('{"__proto__":5}'),
    false,
  );
  assert.equal(Object.getPrototypeOf(d.state), null);
  assert.equal(d.state.__proto__, 5);
  assert.equal(d.tree.text, "<img src=x>");
});
test("worker protocol accepts only finite numeric results, matching frames and checked views", () => {
  const expected = {
    framebuffers: [{ id: "p", width: 1, height: 1, offset: 0 }],
    views: [{ id: "v", offset: 0, length: 1 }],
  };
  const valid = {
    result: [3],
    frames: [{ id: "p", width: 1, height: 1, pixels: new ArrayBuffer(4) }],
    views: [{ id: "v", content: { type: "text", text: "<img src=x>" } }],
  };
  assert.equal(checkReply(valid, expected).views.get("v").text, "<img src=x>");
  for (const raw of [
    { ...valid, result: [NaN] },
    { ...valid, result: ["/api/admin"] },
    { ...valid, frames: [] },
    { ...valid, frames: [{ ...valid.frames[0], pixels: new ArrayBuffer(5) }] },
    { ...valid, frames: [{ ...valid.frames[0], id: "unknown" }] },
    { ...valid, views: [...valid.views, ...valid.views] },
    {
      ...valid,
      views: [
        { id: "v", content: { type: "button", label: "ok", action: "sudo" } },
      ],
    },
    {
      ...valid,
      views: [
        {
          id: "v",
          content: {
            type: "text",
            text: "ok",
            style: { background: "url(/api/admin)" },
          },
        },
      ],
    },
    { op: "workspace_put", path: "bad", data: "bad" },
    { ready: true, op: "workspace_put" },
  ])
    assert.throws(() => checkReply(raw, expected));
  for (const raw of [
    { op: "compute", values: [NaN] },
    { op: "compute", values: ["x"] },
    { op: "fetch", url: "https://example.org" },
  ])
    assert.throws(() => checkRequest(raw));
});
test("loader reads only the explicitly referenced shared files using workspace_get", async () => {
  for (const path of [
    "/data/private",
    "https://example.org/x",
    "/shared/../x",
    "/shared/a//b",
    "/shared/a/./b",
    "/shared/",
    "/shared/a\0b",
  ])
    assert.equal(sharedPath(path), false);
  const calls = [];
  const previous = globalThis.fetch;
  let definition = {
    version: 2,
    wasm: "/shared/workspace/example.wasm",
    layout: { type: "text", text: "safe" },
  };
  globalThis.fetch = async (path, options) => {
    const request = JSON.parse(options.body);
    calls.push({ path, request });
    const bytes = request.path.endsWith(".json")
      ? Buffer.from(JSON.stringify(definition))
      : Buffer.from([0, 97, 115, 109]);
    return new Response(
      JSON.stringify({ ok: { data: bytes.toString("base64") } }),
      { headers: { "content-type": "application/json" } },
    );
  };
  try {
    await assert.rejects(() =>
      loadWidget(JSON.stringify({ path: "/data/root" })),
    );
    assert.equal(calls.length, 0);
    const loaded = await loadWidget(
      JSON.stringify({ path: "/shared/workspace/example.json" }),
    );
    assert.deepEqual(calls, [
      {
        path: "/api/chat",
        request: { op: "workspace_get", path: "workspace/example.json" },
      },
      {
        path: "/api/chat",
        request: { op: "workspace_get", path: "workspace/example.wasm" },
      },
    ]);
    assert.equal(loaded.definition.tree.text, "safe");
    assert.equal(loaded.wasm.length, 4);
    definition = { ...definition, wasm: "https://example.org/w" };
    await assert.rejects(() =>
      loadWidget(JSON.stringify({ path: "/shared/workspace/example.json" })),
    );
    assert.equal(calls.length, 3);
  } finally {
    globalThis.fetch = previous;
  }
});
test("build guard rejects imports from application layers and obvious direct capability sinks", () => {
  for (const [file, source] of [
    ["runtime.ts", 'import {chat} from "../api"'],
    ["protocol.ts", 'export {chat} from "../api"'],
    ["render/view.tsx", 'import {useUI} from "../../ui"'],
    ["render/view.tsx", 'import("../api")'],
    ["render/view.tsx", 'fetch("/api/admin")'],
    ["render/view.tsx", "window.localStorage"],
    [
      "render/view.tsx",
      'const x=<div dangerouslySetInnerHTML={{__html:"x"}} />',
    ],
    ["render/view.tsx", 'import {useWidgetRuntime} from "../runtime"'],
    ["render/view.tsx", 'import {openWidgetWorker} from "../transport"'],
    ["render/view.tsx", 'const x=<img src="/api/admin" />'],
    ["render/view.tsx", "const x=<div {...props} />"],
    ["runtime.ts", 'const w=new Worker("/other.js")'],
    ["worker.ts", 'import {Button} from "@chakra-ui/react"'],
    ["other.ts", "const x=1"],
  ])
    assert.throws(() => checkWidgetModule(file, source));
  assert.doesNotThrow(() =>
    checkWidgetModule(
      "render/view.tsx",
      'import type {WidgetRuntime} from "../runtime"; import {LocalButton} from "./controls";',
    ),
  );
});

test("transport starts only the fixed Worker and emits checked data, not arbitrary host requests", () => {
  const previous = globalThis.Worker;
  const sent = [],
    received = [],
    errors = [];
  let transportWorker;
  globalThis.Worker = class {
    constructor(url) {
      assert.equal(url, "/widget-worker.js");
      transportWorker = this;
    }
    postMessage(message) {
      sent.push(message);
    }
    terminate() {
      this.closed = true;
    }
  };
  try {
    const wasm = new Uint8Array([0, 97, 115, 109]);
    const t = openWidgetWorker(
      {
        wasm,
        exportName: "compute",
        framebuffers: [],
        views: [],
        path: "/api/admin",
      },
      (v) => received.push(v),
      (e) => errors.push(e),
    );
    assert.deepEqual(sent, [
      { op: "init", wasm, exportName: "compute", framebuffers: [], views: [] },
    ]);
    transportWorker.onmessage({ data: { ready: true } });
    t.compute([2, 3]);
    assert.deepEqual(sent[1], { op: "compute", values: [2, 3] });
    assert.throws(() => t.compute(["/api/admin"]));
    transportWorker.onmessage({ data: { result: [5], frames: [], views: [] } });
    assert.equal(received[1].result[0], 5);
    transportWorker.onmessage({ data: { op: "workspace_put", data: "bad" } });
    assert.equal(errors.length, 1);
    assert.equal(transportWorker.closed, true);
    assert.equal(received.length, 2);
    t.close();
  } finally {
    globalThis.Worker = previous;
  }
});

test("numeric display formats are validated and formatting does not change state", () => {
  const value = 3.14159;
  for (const [format, input, expected] of [
    [undefined, value, "3.14159"],
    [".2f", value, "3.14"],
    [".3g", value, "3.14"],
    [".2e", 314, "3.14e+2"],
    [".1%", 0.125, "12.5%"],
    ["d", -3.9, "-3"],
    ["x", 255, "ff"],
    ["X", 255, "FF"],
  ]) {
    const d = parseDefinition(
      {
        version: 2,
        state: [{ id: "x", value: input }],
        layout: { type: "output", ref: "x", format },
      },
      {},
      false,
    );
    assert.equal(formatNumber(d.state.x, d.tree.format), expected);
    assert.equal(d.state.x, input);
    assert.equal(formatNumber(undefined, d.tree.format), "");
  }
  const d = parseDefinition(
    {
      version: 2,
      layout: {
        type: "range",
        id: "x",
        value: value,
        min: 0,
        max: 10,
        step: 0.01,
        format: ".2f",
      },
    },
    {},
    false,
  );
  assert.equal(formatNumber(d.state.x, d.tree.format), "3.14");
  for (const format of [".0g", ".101f", "eval(1)", "2f", { style: "f" }]) {
    assert.throws(() =>
      parseDefinition(
        { version: 2, layout: { type: "output", index: 0, format } },
        {},
        true,
      ),
    );
  }
});

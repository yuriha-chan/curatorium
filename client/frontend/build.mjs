import { build } from "esbuild";
import {
  rm,
  readFile,
  mkdtemp,
  mkdir,
  copyFile,
  readdir,
  rename,
} from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { resolve, join, basename } from "node:path";
// Build away from the served directory: a compiler error must not remove
// existing assets. Publish hashed dependencies before the entry module.
const target = resolve("../priv/static");
const stage = await mkdtemp(resolve("../priv/.frontend-"));
try {
  const result = await build({
    entryPoints: {
      app: "app.tsx",
      math: "node_modules/temml/dist/Temml-Local.css",
    },
    outdir: stage,
    bundle: true,
    format: "esm",
    splitting: true,
    minify: true,
    entryNames: "[name]",
    chunkNames: "assets/[name]-[hash]",
    assetNames: "assets/[name]-[hash]",
    metafile: true,
    loader: { ".woff2": "file", ".woff": "file", ".ttf": "file" },
  });
  // One fixed, classic Worker script, built from the same typed protocol.
  await build({
    entryPoints: ["widget/worker.ts"],
    outfile: join(stage, "widget-worker.js"),
    bundle: true,
    format: "iife",
    minify: true,
  });
  await build({
    entryPoints: ["style.css"],
    outfile: join(stage, "style.css"),
    bundle: true,
    minify: true,
  });
  const files = new Map(
    Object.entries(result.metafile.outputs).map(([p, m]) => [resolve(p), m]),
  );
  const eager = new Set();
  function add(p) {
    if (eager.has(p) || !files.has(p)) return;
    eager.add(p);
    for (const i of files.get(p).imports)
      if (i.kind === "import-statement") add(resolve(i.path));
  }
  add(join(stage, "app.js"));
  let bytes = 0,
    gzip = 0;
  for (const p of eager) {
    const content = await readFile(p);
    bytes += content.length;
    gzip += gzipSync(content).length;
  }
  const assets = await readdir(join(stage, "assets"));
  await mkdir(join(target, "assets"), { recursive: true });
  for (const name of assets)
    await copyFile(join(stage, "assets", name), join(target, "assets", name));
  for (const name of ["style.css", "math.css", "widget-worker.js", "app.js"])
    await rename(join(stage, name), join(target, name));
  for (const name of await readdir(join(target, "assets")))
    if (!assets.includes(name)) await rm(join(target, "assets", name));
  console.log(
    "Startup JavaScript:",
    eager.size,
    "files,",
    bytes,
    "bytes;",
    gzip,
    "bytes gzip (without lazy views)",
  );
} finally {
  await rm(stage, { recursive: true, force: true });
}

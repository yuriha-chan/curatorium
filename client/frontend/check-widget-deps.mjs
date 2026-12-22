// Build-time regression guard, not a sandbox or a proof about malicious
// JavaScript. The widget subtree may not acquire application imports or use
// the direct browser capability/HTML sinks listed below.
import ts from "typescript";
import { readdir, readFile } from "node:fs/promises";
import { resolve, relative, dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("widget", import.meta.url)));
const imports = {
  "view-data.ts": [],
  "protocol.ts": ["./view-data"],
  "definition.ts": ["./protocol", "./view-data"],
  "runtime.ts": [
    "react",
    "./protocol",
    "./definition",
    "./view-data",
    "./transport",
  ],
  "transport.ts": ["./protocol"],
  "worker.ts": ["./protocol"],
};
const forbidden = new Set([
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "EventSource",
  "WebTransport",
  "navigator",
  "localStorage",
  "sessionStorage",
  "indexedDB",
  "caches",
  "document",
  "window",
  "globalThis",
  "eval",
  "Function",
  "importScripts",
  "BroadcastChannel",
  "MessageChannel",
  "SharedWorker",
  "innerHTML",
  "outerHTML",
  "insertAdjacentHTML",
  "dangerouslySetInnerHTML",
  "srcDoc",
]);
export function checkWidgetModule(file, source) {
  const render = file.startsWith("render/");
  if (!render && !Object.hasOwn(imports, file))
    throw new Error("Unclassified widget module: " + file);
  const ast = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const fail = (node, message) => {
    const { line } = ast.getLineAndCharacterOfPosition(node.getStart(ast));
    throw new Error(file + ":" + (line + 1) + ": " + message);
  };
  function checkImport(node, spec, typeOnly) {
    if (!spec || !ts.isStringLiteral(spec))
      fail(node, "Nonliteral module import");
    const name = spec.text;
    if (!render) {
      if (!imports[file].includes(name))
        fail(node, "Forbidden widget dependency " + name);
    } else {
      if (
        name === "react" ||
        name === "@chakra-ui/react" ||
        name === "../protocol" ||
        ((name === "../definition" ||
          name === "../view-data" ||
          name === "../runtime") &&
          typeOnly)
      )
        return;
      // A renderer may depend on another renderer, never on the host adapter.
      const target = relative(
        resolve(root, "render"),
        resolve(root, dirname(file), name),
      );
      if (
        !name.startsWith(".") ||
        isAbsolute(target) ||
        target === ".." ||
        target.startsWith("../")
      )
        fail(node, "Forbidden renderer dependency " + name);
    }
  }
  function visit(node) {
    if (
      ts.isImportDeclaration(node) ||
      (ts.isExportDeclaration(node) && node.moduleSpecifier)
    )
      checkImport(
        node,
        node.moduleSpecifier,
        ts.isImportDeclaration(node)
          ? node.importClause?.isTypeOnly
          : node.isTypeOnly,
      );
    if (
      ts.isImportEqualsDeclaration(node) ||
      ts.isImportTypeNode(node) ||
      (ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) &&
            node.expression.text === "require")))
    )
      fail(node, "Use explicit static imports in widget modules");
    if (
      ts.isJsxAttribute(node) &&
      [
        "src",
        "srcSet",
        "href",
        "action",
        "formAction",
        "ping",
        "poster",
        "srcDoc",
      ].includes(node.name.getText(ast))
    )
      fail(node, "Resource or navigation attribute is not a widget output");
    if (ts.isJsxSpreadAttribute(node))
      fail(node, "Use explicit JSX attributes in widgets");
    if (ts.isIdentifier(node)) {
      const name = node.text;
      if (
        forbidden.has(name) ||
        (name === "Worker" && file !== "transport.ts") ||
        (name === "self" && file !== "worker.ts") ||
        (name === "postMessage" &&
          file !== "transport.ts" &&
          file !== "worker.ts")
      )
        fail(node, "Forbidden direct browser capability " + name);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
}
async function scan(dir) {
  for (const entry of await readdir(resolve(root, dir), {
    withFileTypes: true,
  })) {
    const name = dir ? dir + "/" + entry.name : entry.name;
    if (entry.isDirectory()) await scan(name);
    else if (/\.tsx?$/.test(name))
      checkWidgetModule(name, await readFile(resolve(root, name), "utf8"));
    else throw new Error("Unclassified widget file: " + name);
  }
}
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await scan("");
  console.log("Widget dependency and direct-capability checks passed");
}

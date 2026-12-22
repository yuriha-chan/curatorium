import DOMPurify from "dompurify";
const decode = (b: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true }).decode(b);
export function svgImage(source: string): Blob {
  const sanitized = DOMPurify.sanitize(source, {
    USE_PROFILES: { svg: true, svgFilters: true },
    FORBID_TAGS: [
      "foreignObject",
      "script",
      "animate",
      "animateMotion",
      "animateTransform",
      "set",
      "a",
    ],
  });
  const doc = new DOMParser().parseFromString(sanitized, "image/svg+xml");
  if (
    doc.documentElement.localName !== "svg" ||
    doc.querySelector("parsererror")
  )
    throw new Error("SVGの形式が不正である。");
  for (const e of doc.querySelectorAll("*")) {
    for (const attr of Array.from(e.attributes)) {
      if (
        (["href", "src"].includes(attr.localName) &&
          !attr.value.startsWith("#")) ||
        /url\(\s*['"]?(?!#)[^)]/i.test(attr.value)
      )
        e.removeAttributeNode(attr);
    }
  }
  for (const style of doc.querySelectorAll("style"))
    if (/@import|url\(/i.test(style.textContent ?? "")) style.remove();
  return new Blob([new XMLSerializer().serializeToString(doc)], {
    type: "image/svg+xml",
  });
}
export function imageBlob(data: Uint8Array, path: string): Blob {
  const bytes = new Uint8Array(data);
  const head = Array.from(bytes.slice(0, 12));
  if (head.slice(0, 8).join(",") === "137,80,78,71,13,10,26,10")
    return new Blob([bytes], { type: "image/png" });
  if (head.slice(0, 3).join(",") === "255,216,255")
    return new Blob([bytes], { type: "image/jpeg" });
  if (String.fromCharCode(...head.slice(0, 6)).match(/^GIF8[79]a$/))
    return new Blob([bytes], { type: "image/gif" });
  if (
    String.fromCharCode(...head.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...head.slice(8, 12)) === "WEBP"
  )
    return new Blob([bytes], { type: "image/webp" });
  if (path.toLowerCase().endsWith(".svg")) return svgImage(decode(bytes));
  throw new Error("対応する画像形式ではない。");
}

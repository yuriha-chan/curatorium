import DOMPurify from "dompurify";
import mermaid from "mermaid";

mermaid.initialize({startOnLoad:false, securityLevel:"strict", suppressErrorRendering:true});

type FileReader = (path:string) => Promise<Uint8Array>;
const text = new TextDecoder("utf-8",{fatal:true});
const decode = (data:Uint8Array) => text.decode(data);
let sequence = 0;
const validPath = (p:unknown):p is string => typeof p === "string" && p.startsWith("/shared/") && p.slice(8).split("/").every(x => x !== "" && x !== "." && x !== ".." && !x.includes("\0"));
function element<T extends keyof HTMLElementTagNameMap>(tag:T, value?:string) {
  const e = document.createElement(tag); if (value !== undefined) e.textContent = value; return e;
}
function svgImage(source:string):Blob {
  const sanitized = DOMPurify.sanitize(source, {USE_PROFILES:{svg:true,svgFilters:true}, FORBID_TAGS:["foreignObject","script","animate","animateMotion","animateTransform","set","a"]});
  const doc = new DOMParser().parseFromString(sanitized,"image/svg+xml");
  if (doc.documentElement.localName !== "svg" || doc.querySelector("parsererror")) throw new Error("SVGの形式が不正である。");
  for (const e of doc.querySelectorAll("*")) {
    for (const attr of Array.from(e.attributes)) {
      if ((["href","src"].includes(attr.localName) && !attr.value.startsWith("#")) ||
          /url\(\s*['"]?(?!#)[^)]/i.test(attr.value)) e.removeAttributeNode(attr);
    }
  }
  for (const style of doc.querySelectorAll("style")) if (/@import|url\(/i.test(style.textContent ?? "")) style.remove();
  return new Blob([new XMLSerializer().serializeToString(doc)],{type:"image/svg+xml"});
}
function imageBlob(data:Uint8Array, path:string):Blob {
  const bytes = new Uint8Array(data);
  const head = Array.from(bytes.slice(0,12));
  if (head.slice(0,8).join(",") === "137,80,78,71,13,10,26,10") return new Blob([bytes],{type:"image/png"});
  if (head.slice(0,3).join(",") === "255,216,255") return new Blob([bytes],{type:"image/jpeg"});
  if (String.fromCharCode(...head.slice(0,6)).match(/^GIF8[79]a$/)) return new Blob([bytes],{type:"image/gif"});
  if (String.fromCharCode(...head.slice(0,4)) === "RIFF" && String.fromCharCode(...head.slice(8,12)) === "WEBP") return new Blob([bytes],{type:"image/webp"});
  if (path.toLowerCase().endsWith(".svg")) return svgImage(decode(bytes));
  throw new Error("対応する画像形式ではない。");
}
function attachImage(target:HTMLElement, blob:Blob, alt:string) {
  const img = element("img"); img.alt = alt; img.loading = "lazy";
  const url = URL.createObjectURL(blob);
  img.addEventListener("load",()=>URL.revokeObjectURL(url),{once:true});
  img.addEventListener("error",()=>{URL.revokeObjectURL(url);img.replaceWith(element("span","画像を表示できない。"));},{once:true});
  img.src = url; target.replaceChildren(img);
}
export function previewFile(target:HTMLElement, bytes:Uint8Array, path:string) {
  try {attachImage(target,imageBlob(bytes,path),path); return;}
  catch (err) {if (/\.(?:png|jpe?g|gif|webp|svg)$/i.test(path)) throw err;}
  const content = decode(bytes);
  if (content.includes("\0")) throw new Error("この形式はダウンロードして確認する。");
  target.replaceChildren(element("pre",content));
}
const workers = new Map<HTMLElement,Worker>();
const definitions = new WeakMap<HTMLElement,string>();
const loading = new WeakSet<HTMLElement>();
const pending = new WeakSet<HTMLElement>();
function dispose() {
  for (const [e,w] of workers) if (!e.isConnected) {w.terminate();workers.delete(e);}
}
new MutationObserver(dispose).observe(document.documentElement,{subtree:true,childList:true});
function numeric(value:unknown):value is number {return typeof value === "number" && Number.isFinite(value);}

async function widget(target:HTMLElement, read:FileReader) {
  if (loading.has(target)) {pending.add(target);return;}
  loading.add(target);
  try {
    const reference = JSON.parse(target.dataset.widget!);
    if (!validPath(reference.path)) throw new Error("共有領域の定義を指定する。");
    const definitionText = decode(await read(reference.path));
    const def = JSON.parse(definitionText);
    if (!Array.isArray(def.widgets)) throw new Error("widgets配列が必要である。");
    let wasm:Uint8Array|undefined;
    if (def.wasm !== undefined) {
      if (!validPath(def.wasm)) throw new Error("WASMは共有領域のファイルを指定する。");
      wasm = await read(def.wasm);
    }
    const fingerprint = definitionText + (wasm ? ":" + Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new Uint8Array(wasm)))).join(",") : "");
    if (definitions.get(target) === fingerprint || !target.isConnected) return;
    const root = element("div"); root.className = "widget-body";
    const values:number[] = [], outputs:HTMLOutputElement[] = [];
    let worker:Worker|undefined;
    const send = () => worker?.postMessage({op:"compute", values});
    for (const w of def.widgets) {
      if (!w || typeof w !== "object") throw new Error("ウィジェットの定義が不正である。");
      const caption = typeof w.label === "string" ? w.label : "";
      if (w.type === "text") {root.append(element("p",String(w.text ?? "")));continue;}
      if (w.type === "output") {const output = element("output"); outputs.push(output); root.append(element("span",caption),output); continue;}
      if (!["number","range","checkbox"].includes(w.type)) throw new Error("未対応のウィジェット: "+String(w.type));
      const input = element("input"), label = element("label",caption);
      input.type = w.type;
      const initial = reference.data && typeof w.id === "string" && Object.hasOwn(reference.data,w.id) ? reference.data[w.id] : w.value;
      if (!numeric(initial)) throw new Error("数値の初期値を指定する。");
      if (w.type === "range") {
        if (!numeric(w.min) || !numeric(w.max) || !numeric(w.step) || w.max < w.min || w.step <= 0) throw new Error("rangeのmin/max/stepが不正である。");
        input.min = String(w.min);input.max = String(w.max);input.step = String(w.step);
      }
      if (w.type === "checkbox") input.checked = initial !== 0;
      else {input.value = String(initial); if (w.type === "number") input.step = "any";}
      const index = values.length;
      values.push(w.type === "checkbox" ? Number(input.checked) : input.valueAsNumber);
      input.addEventListener("input",()=>{const v = w.type === "checkbox" ? Number(input.checked):input.valueAsNumber;if(numeric(v)){values[index]=v;send();}});
      label.append(input);root.append(label);
    }
    workers.get(target)?.terminate();workers.delete(target);
    if (wasm) {
      worker = new Worker("/widget-worker.js");workers.set(target,worker);
      worker.onmessage = e => {
        if (e.data.error) {target.append(element("p",String(e.data.error)));worker?.terminate();workers.delete(target);return;}
        if (e.data.ready) send();
        else outputs.forEach((out,i)=>out.value=String((Array.isArray(e.data.result) ? e.data.result[i] : e.data.result) ?? ""));
      };
      worker.onerror = () => {target.append(element("p","WASMの実行に失敗した。"));worker?.terminate();workers.delete(target);};
      worker.postMessage({op:"init", wasm, exportName:typeof def.export === "string" ? def.export : "compute"});
    }
    definitions.set(target,fingerprint);
    target.replaceChildren(root);
  } catch(err) {
    workers.get(target)?.terminate();workers.delete(target);definitions.delete(target);
    target.replaceChildren(element("p",String(err)));
  } finally {loading.delete(target);if(pending.delete(target)&&target.isConnected)void widget(target,read);}
}
export function refreshWidgets(root:HTMLElement, read:FileReader) {
  dispose();
  for (const target of root.querySelectorAll<HTMLElement>("[data-widget]")) void widget(target,read);
}
export function renderVisuals(root:HTMLElement, read:FileReader) {
  for(const target of root.querySelectorAll<HTMLElement>("[data-shared-image]")) {
    const path = target.dataset.sharedImage!;
    if (!validPath(path)) continue;
    void read(path).then(data=>{if(target.isConnected)attachImage(target,imageBlob(data,path),target.textContent??"");}).catch(err=>{if(target.isConnected)target.append(element("span",String(err)));});
  }
  for (const block of root.querySelectorAll<HTMLElement>("pre > code.language-mermaid")) {
    const target = element("div");target.className="mermaid-view";
    const source = block.textContent ?? "";block.parentElement!.replaceWith(target);
    // Some Mermaid directives can alter config; only use the fixed strict configuration.
    if (/%%\s*\{|^\s*---\s*$/m.test(source)) {target.textContent="Mermaidの設定ディレクティブは使用できない。";continue;}
    void mermaid.render("diagram"+(++sequence),source).then(({svg})=>{if(target.isConnected)attachImage(target,svgImage(svg),"Mermaid");}).catch(err=>{if(target.isConnected)target.replaceChildren(element("pre",source),element("p",String(err)));});
  }
  for (const block of root.querySelectorAll<HTMLElement>("pre > code.language-widget")) {
    const target = element("div");target.className="dynamic-widget";target.dataset.widget=block.textContent??"";block.parentElement!.replaceWith(target);
  }
  refreshWidgets(root,read);
}

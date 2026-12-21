import MarkdownIt from "markdown-it";
import hljs from "highlight.js";
import {renderVisuals, refreshWidgets, previewFile} from "./visuals";

const markdown = new MarkdownIt({html:false, linkify:true, breaks:true, highlight:(code, language) =>
  language && hljs.getLanguage(language) ? hljs.highlight(code, {language, ignoreIllegals:true}).value : ""});
markdown.renderer.rules.image = (tokens, idx) => {
  const token = tokens[idx], src = String(token.attrGet("src") ?? ""), alt = markdown.utils.escapeHtml(token.content);
  return src.startsWith("/shared/") ? '<span class="inline-image" data-shared-image="' + markdown.utils.escapeHtml(src) + '">' + alt + '</span>' : alt;
};
type Reply = Record<string, any>;
type ExecutionEvent = {id: number; at: number; actor: string; kind: string; title: string|null; state: string; parent: number|null; related: string|null};
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const value = (id: string) => el<HTMLInputElement>(id).value;
function node<K extends keyof HTMLElementTagNameMap>(tag: K, content = "", cls = "") {
  const n = document.createElement(tag);
  n.textContent = content;
  if (cls) n.className = cls;
  return n;
}
function notice(text: string, error = false) {
  const n = el("notice"); n.hidden = !text; n.textContent = text; n.classList.toggle("error", error);
}
const errorLabels: Record<string, string> = {
  generation_cancelled:"応答を中断した。",
  generation_not_active:"応答生成は終了している。",
  history_storage_failed:"対話履歴の読み書きに失敗した。",
  workspace_operation_failed:"共有ファイルを読み書きできない。",
  invalid_effort:"指定したeffortは利用できない。",
  direct_change_denied_or_stale:"直接変更の権限がないか、構成が変更された。",
  session_required: "パスキーでログインする必要がある。",
  sudo_required: "パスキーで管理権限を有効化する必要がある。",
  stale_rollback_preview: "構成が変更されたため、履歴を開き直して復元内容を確認する必要がある。",
  revision_not_found: "指定されたタスクの履歴が見つからない。",
  invalid_task_revision: "このタスクは復元対象にできない。",
  denied_or_not_task: "タスク履歴を参照する権限がないか、対象外である。",
  events_denied: "対話タスクに実行イベントの取得権限がない。",
  container_unavailable: "対象コンテナに接続できない。",
  container_send_failed: "コンテナへの要求送信に失敗した。",
  container_response_timeout: "コンテナからの応答が時間内に得られなかった。",
  container_response_closed: "コンテナが応答を返す前に接続を切断した。",
  container_response_invalid: "コンテナから受信した応答がJSONオブジェクトではない。",
  container_response_failed: "コンテナから応答を受信できなかった。",
  initialization_denied: "初期化パスワードが一致しない。稼働中のauthサービスからCLIで再取得して入力する。",
  authentication_failed: "パスキーの検証に失敗した。",
  invalid_tool_call: "ツール要求の形式が不正である。実行せずに終了した。",
  unexpected_tool_call: "ツールを指定していない推論でツール要求が返された。",
  invalid_tools: "ツール定義が不正である。",
  conversation_busy: "この会話は応答を作成中である。",
  model_route_changed: "モデル接続が変更された。再度指示する。",
  model_not_available: "利用できないモデルである。",
  invalid_model: "モデル選択が不正である。",
  protocol_not_supported: "この接続ではResponses APIを利用できない。",
  conversation_unavailable: "対話コンテナに会話状態が存在しない。",
  incomplete_completion: "モデル応答が完了する前に終了した。",
  invalid_provider_response: "モデルAPIの応答形式が不正である。",
  provider_request_failed: "モデルAPIが要求を拒否した。",
  provider_unreachable: "モデルAPIに接続できないか、応答を取得できなかった。",
  chatgpt_invalid_callback: "認証後のコールバックURL全体を貼り付ける必要がある。",
  chatgpt_invalid_state: "開始した認証とコールバックが一致しない。認証を開始し直す。",
  chatgpt_authorization_expired: "認証の期限が切れたか、認証を開始したセッションと一致しない。開始し直す。",
  chatgpt_authorization_denied: "OpenAIで認証が拒否された。",
  chatgpt_missing_code: "コールバックURLに認証コードがない。",
  chatgpt_missing_client: "コールバックURLに発行されたクライアントIDがない。",
  chatgpt_client_mismatch: "登録済みのクライアントIDと認証応答が一致しない。",
  chatgpt_token_unreachable: "LLMサービスからOpenAIのトークンエンドポイントに接続できない。",
  chatgpt_token_exchange_failed: "OpenAIが認証コードまたはトークンの交換を拒否した。",
  chatgpt_invalid_token_response: "OpenAIのトークン応答が不正である。",
  chatgpt_signing_keys_failed: "OpenAIの署名検証鍵を取得できなかった。",
  chatgpt_storage_failed: "LLMサービスの認証情報を読み書きできなかった。",
  chatgpt_identity_verification_failed: "OpenAIのIDトークンを検証できなかった。",
  chatgpt_account_mismatch: "登録済みのChatGPTアカウントと一致しない。",
  plan_permission_required: "ChatGPTプランを利用する権限が許可されていない。もう一度認証して許可する。",
  invalid_tokens: "必要なアクセストークンまたはリフレッシュトークンがない。",
  invalid_token_type: "OpenAIのトークン種別が不正である。",
  invalid_expiry: "OpenAIのトークン有効期限が不正である。",
  chatgpt_not_connected: "ChatGPTにログインする必要がある。",
  chatgpt_no_models: "ChatGPTの認証は登録されているが、このアカウントから表示可能なモデルが返されなかった。",
  catalog_unavailable: "モデル一覧の取得処理に失敗した。",
  go_client_registration_failed: "OpenCode ConsoleにCuratoriumを登録できなかった。",
  go_auth_start_failed: "OpenCode Goの認証を開始できなかった。",
  go_authorization_in_progress: "別のセッションでGoの認証が進行中である。",
  go_authorization_expired: "OpenCode Goの確認コードが期限切れである。ログインを開始し直す。",
  go_authorization_denied: "OpenCode Goの認証が拒否された。",
  go_authorization_failed: "OpenCode Goの認証を完了できなかった。",
  go_invalid_authorization: "OpenCode Consoleの認証応答が不正である。",
  go_workspace_required: "Go契約があるワークスペースを認証時に選択する必要がある。",
  go_workspace_changed: "認証されたワークスペースが変更された。再ログインが必要である。",
  go_subscription_required: "選択したワークスペースのGoモデルを利用できない。",
  go_catalog_failed: "Goの利用可能モデルを確認できなかった。",
  go_invalid_token: "OpenCode Goの認証情報を検証できなかった。",
  go_not_connected: "OpenCode Goにログインする必要がある。",
  go_reauthentication_required: "OpenCode Goの再ログインが必要である。",
  go_refresh_failed: "OpenCode Goの認証情報を更新できなかった。",
  go_invalid_key: "Go APIキーが不正である。",
  credential_not_configured: "LLM接続画面でモデルを設定する必要がある。",
  approval_requires_current_review_authorization: "現在の構成に対するレビューと、構成変更の権限が必要である。"
};
function explain(err: unknown) {
  const s = err instanceof Error ? err.message : String(err);
  return (errorLabels[s] ?? s) + (err instanceof Error && typeof (err as any).detail === "string" ? "：" + (err as any).detail : "");
}
function providerError(result: Reply|string) {
  const code = typeof result === "string" ? result : result.error;
  const status = typeof result === "string" ? null : result.status;
  const detail = typeof result === "string" ? null : result.provider_error;
  return (errorLabels[code] ?? code) + (Number.isInteger(status) ? " (HTTP " + status +
    (detail ? ", " + detail : "") + ")" : "");
}
async function request(path: string, body?: Reply) {
  const r = await fetch(path, body === undefined ? {} : {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
  const raw = await r.text();
  let result:Reply;
  try { result = JSON.parse(raw); } catch {throw new Error("HTTP " + r.status + "：" + raw);}
  if (!r.ok || result.error) {
    const code = result.error ?? "request_failed";
    if (Number.isInteger(result.status)) throw new Error(providerError(result));
    if (typeof code === "object") throw Object.assign(new Error(JSON.stringify(code)),{detail:code});
    throw Object.assign(new Error(code), {detail:result.detail});
  }
  return result.ok;
}
const auth = (op: string, fields: Reply = {}) => request("/api/auth", {op, ...fields});
const admin = (op: string, fields: Reply = {}) => request("/api/admin", {op, ...fields});
function action(id: string, fn: () => Promise<void>, submit = false) {
  el(id).addEventListener(submit ? "submit" : "click", async e => {
    e.preventDefault();
    const target = el(id), buttons = target instanceof HTMLButtonElement ? [target] : Array.from(target.querySelectorAll("button"));
    if (buttons.some(b => b.disabled)) return;
    buttons.forEach(b => b.disabled = true);
    try { notice(""); await fn(); }
    catch (err) { notice(explain(err), true); }
    finally { buttons.forEach(b => b.disabled = false); }
  });
}
function decode(s: string): ArrayBuffer {
  const binary = atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
  const data = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
  return data.buffer;
}
function encode(ab: ArrayBuffer): string {
  return btoa(Array.from(new Uint8Array(ab), n => String.fromCharCode(n)).join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function passkey(purpose: "register"|"login"|"sudo", fields: Reply = {}) {
  if (!window.PublicKeyCredential || !navigator.credentials) throw new Error("このブラウザまたは接続ではパスキーを利用できない。");
  const {id, options} = await auth(purpose + "_begin", fields);
  const publicKey = {...options, challenge: decode(options.challenge)};
  for (const key of ["allowCredentials", "excludeCredentials"]) {
    if (options[key]) publicKey[key] = options[key].map((x: Reply) => ({...x, id: decode(x.id)}));
  }
  let credential: PublicKeyCredential|null;
  let response: Reply;
  if (purpose === "register") {
    publicKey.user = {...options.user, id: decode(options.user.id)};
    credential = await navigator.credentials.create({publicKey}) as PublicKeyCredential|null;
    if (!credential) throw new Error("パスキーの登録が中断された。");
    const r = credential.response as AuthenticatorAttestationResponse;
    response = {clientDataJSON: encode(r.clientDataJSON), attestationObject: encode(r.attestationObject)};
  } else {
    credential = await navigator.credentials.get({publicKey}) as PublicKeyCredential|null;
    if (!credential) throw new Error("パスキー認証が中断された。");
    const r = credential.response as AuthenticatorAssertionResponse;
    response = {clientDataJSON: encode(r.clientDataJSON), authenticatorData: encode(r.authenticatorData),
      signature: encode(r.signature), userHandle: r.userHandle ? encode(r.userHandle) : null};
  }
  await auth(purpose + "_finish", {id, credential: {id: credential.id, rawId: encode(credential.rawId), type: credential.type, response, clientExtensionResults: credential.getClientExtensionResults()}});
}
let initialized = false, authenticated = false, sudo = false, view = "dialogue";
let events: ExecutionEvent[] = [], stream: EventSource|null = null, activityGeneration = 0;
let eventsBefore: number|null = null;
let activeRequest: string|null = null;
let chatAbort: AbortController|null = null;
let historyGeneration = 0;
let conversationId:number|null = null;
let settingsQueue:Promise<unknown> = Promise.resolve();
let settingsGeneration=0;
let chatCatalogGeneration = 0, providerCatalogGeneration = 0;
const titles: Record<string, string> = {dialogue: "対話", activity: "実行イベント", admin: "構成管理", workspace:"共有ファイル", providers: "LLM接続"};
let pendingCallback = "";
let goAttempt: string|null = null;
let goTimer: number|undefined;
if (location.hash.startsWith("#oauth=")) {
  try { pendingCallback = decodeURIComponent(location.hash.slice(7).replace(/\+/g, "%20")); } catch {}
  history.replaceState(null, "", location.pathname);
}
const iconPaths: Record<string,string[]> = {
  message:["M21 11.5a8.4 8.4 0 0 1-9 8.5 9 9 0 0 1-4-.9L3 21l1.9-5A8.5 8.5 0 1 1 21 11.5Z"],
  activity:["M3 12h4l3-8 4 16 3-8h4"],
  settings:["M4 7h16M4 17h16","M9 4v6M15 14v6"],
  folder:["M3 6h7l2 2h9v12H3z"], link:["M10 13a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-2 2","M14 11a4 4 0 0 0-6 0l-4 4a4 4 0 0 0 6 6l2-2"],
  plus:["M12 5v14M5 12h14"], menu:["M4 6h16M4 12h16M4 18h16"],
  close:["m6 6 12 12M18 6 6 18"], copy:["M8 8h12v12H8z","M16 8V4H4v12h4"],
  check:["m5 12 4 4L19 6"], send:["M12 19V5m-7 7 7-7 7 7"], stop:["M6 6h12v12H6z"],
  file:["M5 3h9l5 5v13H5z","M14 3v6h5"], refresh:["M20 7v5h-5","M4 17v-5h5","M5 8a8 8 0 0 1 15 4M19 16A8 8 0 0 1 4 12"]
};
function setIcon(target:HTMLElement, name:string) {
  const svg=document.createElementNS("http://www.w3.org/2000/svg","svg");
  svg.setAttribute("viewBox","0 0 24 24");svg.setAttribute("fill","none");svg.setAttribute("stroke","currentColor");svg.setAttribute("stroke-width","1.8");svg.setAttribute("stroke-linecap","round");svg.setAttribute("stroke-linejoin","round");svg.setAttribute("aria-hidden","true");
  for (const d of iconPaths[name]) {const p=document.createElementNS(svg.namespaceURI,"path");p.setAttribute("d",d);svg.append(p);}
  target.replaceChildren(svg);
}
for (const target of document.querySelectorAll<HTMLElement>("[data-icon]")) setIcon(target,target.dataset.icon!);
function setSidebar(open:boolean) {
  document.body.classList.toggle("sidebar-open",open);
  el("menu-toggle").setAttribute("aria-expanded",String(open));
  el("sidebar-backdrop").hidden=!open;
}
el("menu-toggle").addEventListener("click",()=>setSidebar(!document.body.classList.contains("sidebar-open")));
el("sidebar-backdrop").addEventListener("click",()=>{setSidebar(false);el("menu-toggle").focus();});
document.addEventListener("keydown",e=>{if(e.key==="Escape"&&document.body.classList.contains("sidebar-open")){setSidebar(false);el("menu-toggle").focus();}});
matchMedia("(min-width:781px)").addEventListener("change",()=>setSidebar(false));
function sectionTab(group:"admin"|"provider",tab:string) {
  for(const control of document.querySelectorAll<HTMLButtonElement>("[data-"+group+"-tab]")) {
    const selected=control.getAttribute("data-"+group+"-tab")===tab;
    control.classList.toggle("selected",selected);control.setAttribute("aria-pressed",String(selected));
  }
  for(const section of document.querySelectorAll<HTMLElement>("[data-"+group+"-section]"))
    section.hidden=section.getAttribute("data-"+group+"-section")!==tab;
}
for(const group of ["admin","provider"] as const){
  for(const control of document.querySelectorAll<HTMLButtonElement>("[data-"+group+"-tab]"))
    control.addEventListener("click",()=>{
      if(group==="admin"){el("admin-detail-panel").hidden=true;el("proposal-detail").replaceChildren();}
      sectionTab(group,control.getAttribute("data-"+group+"-tab")!);
    });
}
sectionTab("admin","containers");sectionTab("provider","chatgpt");
el("chat-settings-open").addEventListener("click",()=>el<HTMLDialogElement>("chat-settings").showModal());
el("chat-settings-close").addEventListener("click",()=>el<HTMLDialogElement>("chat-settings").close());
function setView(next: string) {
  const enteringDialogue = el("dialogue-view").hidden && authenticated && next === "dialogue";
  if (view !== next) el<HTMLDetailsElement>("account-menu").open = false;
  if(view!==next || !authenticated) setSidebar(false);
  view = next;
  document.body.dataset.view = authenticated ? next : "login";
  el("login-view").hidden = authenticated;
  for (const k of Object.keys(titles)) el(k + "-view").hidden = !authenticated || k !== next;
  el("page-title").textContent = authenticated ? titles[next] : "接続";
  for (const button of document.querySelectorAll<HTMLElement>("[data-view]")) {
    const selected = button.dataset.view === next;
    button.classList.toggle("selected", selected);
    if (selected) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  if (enteringDialogue) requestAnimationFrame(scrollMessages);
}
async function refreshSession() {
  const wasAuthenticated = authenticated;
  try {
    const s = await request("/api/session");
    initialized = s.initialized; authenticated = s.authenticated; sudo = s.sudo;
    el("login-title").textContent = initialized ? "パスキーでログイン" : "Curatoriumを初期化";
    el("login-description").textContent = initialized ? "登録済みのパスキーで接続する。" : "CLIに表示された初期化パスワードで最初のパスキーを登録する。";
    el("init-label").hidden = initialized;
    el<HTMLButtonElement>("login-button").disabled = false;
    el("login-button").textContent = initialized ? "パスキーでログイン" : "パスキーを登録";
    el("retry").hidden = true;
  } catch (err) {
    authenticated = false; sudo = false;
    el("login-title").textContent = "authサービスに接続できない";
    el("login-description").textContent = explain(err);
    el<HTMLButtonElement>("login-button").disabled = true;
    el("retry").hidden = false;
  }
  el("navigation").hidden = el("account-menu").hidden = el("conversations-panel").hidden = el("menu-toggle").hidden = !authenticated;
  const state = authenticated ? (sudo ? "管理権限 有効" : "認証済み") : "未認証";
  el("session-status").textContent = state;
  el("auth-indicator").replaceChildren(node("span", "", "dot"), node("span", state));
  el("sudo").textContent = sudo ? "管理権限を更新" : "管理権限を有効化";
  setView(view);
  if (authenticated && wasAuthenticated && activeRequest && !chatAbort) void refreshHistory().catch(() => {});
  if (authenticated && !wasAuthenticated) {
    void refreshEvents();
    void refreshHistory().catch(err => notice(explain(err), true));
    if (!pendingCallback) {
      if (view === "dialogue") void loadChatModels().catch(err => notice(explain(err), true));
      else if (view === "providers") void refreshProviderModels().catch(err => notice(explain(err), true));
      else if (view === "admin") void refreshAdmin().catch(err => notice(explain(err), true));
      else if (view === "workspace") void refreshWorkspace().catch(err => notice(explain(err), true));
    }
    if (pendingCallback) {
      setView("providers"); sectionTab("provider","chatgpt"); el<HTMLInputElement>("callback-url").value = pendingCallback;
      if (sudo) {
        try { await finishCallback(); }
        catch (err) {notice(explain(err), true);}
      } else notice("管理権限を有効化してから認証を完了する。");
    }
  } else if (!authenticated) {
    chatCatalogGeneration++; providerCatalogGeneration++; clearModels();
    el("admin-detail-panel").hidden = true; el("proposal-detail").replaceChildren();
    el("containers").replaceChildren(); el("configuration").replaceChildren(); el("proposals-list").replaceChildren();
    auditGeneration++; el("audit-log").replaceChildren(); el("audit-log").hidden = true; el<HTMLTextAreaElement>("proposal-json").value = "";
    closeGoPanel(); stream?.close(); stream = null; activityGeneration++; events = []; eventsBefore = null; el("older-events").hidden = true; renderEvents(); historyGeneration++; chatAbort?.abort(); chatAbort = null; activeRequest = null; setChatBusy(false); draftChanges = []; draftEpoch = null; actualAdminStatus = null; renderDraft(); el("workspace-files").replaceChildren(); el("workspace-preview").replaceChildren(); el("workspace-preview").hidden=true; el("conversation-list").replaceChildren(); clearAttachments(); workspaceTransfer?.abort(); conversationId=null; el<HTMLDialogElement>("chat-settings").close(); el("chat-model").replaceChildren(new Option("既定のモデル", "")); el("messages").replaceChildren();
  }
}
const labels: Record<string,string> = {change_proposed:"構成変更を提案", change_approved:"構成変更を承認", change_rejected:"構成変更を拒否", task_rolled_back:"タスク構成を復元", activity:"タスクの進行", change_applied:"構成変更を直接適用"};
function renderEvents() {
  const ids = new Set(events.map(e => e.id));
  const children = new Map<number|null, ExecutionEvent[]>();
  for (const event of events) {
    const parent = event.parent !== null && ids.has(event.parent) && event.parent < event.id ? event.parent : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent)!.push(event);
  }
  function make(e: ExecutionEvent): HTMLElement {
    const descendants = children.get(e.id);
    const item = node(descendants?.length ? "details" : "div", "", "event");
    item.dataset.eventId = String(e.id);
    if (item instanceof HTMLDetailsElement) item.open = true;
    const row = node(descendants?.length ? "summary" : "div", "", "event-row");
    const symbol = node("span", e.state === "error" ? "!" : e.state === "start" ? "○" : "✓", "event-symbol");
    const body = node("span", "", "event-body");
    body.append(node("span", e.title ?? labels[e.kind] ?? e.kind, "event-title"),
      node("span", [e.actor, e.related, new Date(e.at * 1000).toLocaleTimeString()].filter(Boolean).join(" · "), "event-meta"));
    row.append(symbol, body); item.append(row);
    if (descendants?.length) {const branch = node("div", "", "event-children"); descendants.forEach(d => branch.append(make(d))); item.append(branch);}
    return item;
  }
  for (const target of [el("full-event-tree")]) {
    const closed = new Set(Array.from(target.querySelectorAll<HTMLDetailsElement>("details:not([open])")).map(x => x.dataset.eventId));
    target.replaceChildren();
    const roots = children.get(null) ?? [];
    if (!roots.length) target.append(node("p", "実行イベントはまだない。", "empty"));
    else roots.slice().reverse().forEach(e => target.append(make(e)));
    target.querySelectorAll<HTMLDetailsElement>("details").forEach(d => {if (closed.has(d.dataset.eventId)) d.open = false;});
  }
}
async function refreshEvents() {
  const generation = ++activityGeneration;
  stream?.close(); stream = null;
  let cursor = events.at(-1)?.id ?? 0;
  let read = false;
  eventsBefore = null; el("older-events").hidden = true;
  try {
    const data = await request("/api/events");
    if (generation !== activityGeneration || !authenticated) return;
    events = data.items; eventsBefore = data.next_before; el("older-events").hidden = eventsBefore == null;
    cursor = events.at(-1)?.id ?? 0; renderEvents(); read = true;
  } catch (err) { if (generation === activityGeneration) el("stream-status").textContent = explain(err); }
  if (generation !== activityGeneration || !authenticated) return;
  const s = new EventSource("/api/events/stream?after=" + cursor);
  stream = s;
  s.onopen = () => {el("stream-status").textContent = "リアルタイム更新中";};
  s.onmessage = ev => {
    const item: ExecutionEvent = JSON.parse(ev.data);
    if (!events.some(e => e.id === item.id)) {events.push(item); renderEvents();if(item.state==="done"||item.state==="error")refreshWidgets(el("messages"),readShared);}
    if (activeRequest && !chatAbort && item.actor === "dialogue") {
      if (["start","progress","done","error"].includes(item.state)) void refreshHistory().catch(() => {});
    }
  };
  s.addEventListener("denied", e => {
    s.close(); const result = JSON.parse((e as MessageEvent).data);
    el("stream-status").textContent = explain(result.error);
  });
  s.onerror = () => {el("stream-status").textContent = read ? "ストリームの再接続待ち" : "イベント取得権限・接続を確認";};
}
async function olderEvents() {
  if (eventsBefore == null) return;
  const generation = activityGeneration, button = el<HTMLButtonElement>("older-events");
  button.disabled = true;
  try {
    const page = await request("/api/events?before=" + eventsBefore);
    if (generation !== activityGeneration || !authenticated) return;
    const ids = new Set(events.map(e => e.id));
    events = [...page.items.filter((e: ExecutionEvent) => !ids.has(e.id)), ...events];
    eventsBefore = page.next_before;
    button.hidden = eventsBefore == null;
    renderEvents();
  } finally {button.disabled = false;}
}
function scrollMessages() {
  const m = el("messages");
  m.scrollTop = m.scrollHeight;
}
function fitViewport() {
  const m = el("messages");
  const atBottom = m.scrollHeight - m.scrollTop - m.clientHeight < 48;
  const height = window.visualViewport?.height;
  if (height && window.visualViewport?.scale === 1) document.documentElement.style.setProperty("--viewport-height", height + "px");
  else document.documentElement.style.removeProperty("--viewport-height");
  if (atBottom && view === "dialogue") requestAnimationFrame(scrollMessages);
}
window.visualViewport?.addEventListener("resize", fitViewport);
window.addEventListener("resize", fitViewport);
fitViewport();
async function readShared(path:string) {
  const data = await request("/api/chat",{op:"workspace_get",path:path.slice(8)});
  return Uint8Array.from(atob(data.data), c=>c.charCodeAt(0));
}
function renderMarkdown(target: HTMLElement, content: string, rich=true) {
  target.dataset.messageText = content;
  target.innerHTML = markdown.render(content);
  for (const link of target.querySelectorAll<HTMLAnchorElement>("a")) {
    link.rel = "noopener noreferrer"; link.target = "_blank";
    const path = link.getAttribute("href") ?? "";
    if(path.startsWith("/shared/")) {
      link.addEventListener("click",async e=>{e.preventDefault();try{await switchView("workspace");await showPreview(path.slice(8));}catch(err){notice(explain(err),true);}});
    }
  }
  if(rich) renderVisuals(target,readShared);
}
function pushMessage(role: "user"|"assistant"|"error", content: string, proposals: string[] = [], id?:number) {
  el("messages").querySelector(".empty-chat")?.remove();
  const row = node("div", "", "message " + role);
  const bubble = node("div", "", "bubble");
  if (role === "assistant" || role === "user") renderMarkdown(bubble,content);
  else bubble.textContent = explain(content);
  const header=node("div","","message-heading");
  header.append(node("span", (role === "user" ? "あなた" : role === "assistant" ? "Curatorium" : "エラー") + (id ? " · "+id : ""), "message-role"));

  row.append(header,bubble);
  for (const id of proposals) {
    row.append(button("提案を確認 · " + id, async () => {await switchView("admin"); await showProposal(id);}));
  }
  if(role!=="error") {
    const toolbar=node("div","","message-tools");
    const copy=button("",async()=>{await navigator.clipboard.writeText(bubble.dataset.messageText??content);setIcon(copy,"check");copy.title="コピー済み";},"icon-button");
    copy.setAttribute("aria-label","コピー");copy.title="コピー";setIcon(copy,"copy");
    toolbar.append(copy);row.append(toolbar);
  }
  el("messages").append(row); scrollMessages();
  return bubble;
}
function setChatBusy(busy: boolean) {
  el("stop-chat").hidden = !busy;
  el<HTMLButtonElement>("clear-history").disabled=busy;
  el<HTMLButtonElement>("chat-attachment-open").disabled=busy;
  el<HTMLButtonElement>("conversation-create").disabled=chatAbort!==null;
  for(const b of el("conversation-list").querySelectorAll("button")) b.disabled=chatAbort!==null;
  updateSendButton();
  el("chat-activity").hidden = !busy;
  if (busy) el("chat-activity").textContent = "思考中";
}
function setUsage(usage:Reply|null) {
  const fmt=(v:number)=>v>=1000 ? Number((v/1000).toFixed(1))+"K":String(v);
  el("context-usage").textContent = usage && Number.isInteger(usage.input_tokens) ?
    "（"+fmt(usage.input_tokens)+(Number.isInteger(usage.cached_tokens)?" / キャッシュ済み "+fmt(usage.cached_tokens):" / キャッシュ済み 不明")+"）":"";
}
function updateModelLabel() {
  const select=el<HTMLSelectElement>("chat-model"), effort=value("chat-effort");
  el("selected-model").textContent=(select.selectedOptions[0]?.text??"既定のモデル")+(effort?" · "+effort:"");
}
function setModel(selection:Reply|null) {
  const select=el<HTMLSelectElement>("chat-model"), selected=selection?JSON.stringify({provider:selection.provider,model:selection.model}):"";
  if(selected && !Array.from(select.options).some(o=>o.value===selected)) select.append(new Option(selection!.model,selected));
  select.value=selected;
  updateModelLabel();
}
async function refreshConversations() {
  const rows=await request("/api/chat",{op:"conversations"});
  const list=el("conversation-list");
  if(!rows.some((r:Reply)=>r.id===conversationId)) {
    const stored=Number(localStorage.getItem("curatorium-conversation"));
    conversationId=rows.some((r:Reply)=>r.id===stored)?stored:rows[0].id;
  }
  list.replaceChildren(...rows.map((r:Reply)=>{
    const b=button(r.title||"新規会話",async()=>{if(chatAbort)return;conversationId=r.id;setSidebar(false);await switchView("dialogue");},"conversation-button");
    b.dataset.conversation=String(r.id);b.title=r.title||"新規会話";b.disabled=chatAbort!==null;
    if(r.id===conversationId){b.classList.add("selected");b.setAttribute("aria-current","true");}
    return b;
  }));
  renderAttachments();
  localStorage.setItem("curatorium-conversation",String(conversationId));
}
async function refreshHistory() {
  const generation = ++historyGeneration;
  await settingsQueue.catch(()=>{});
  await refreshConversations();
  const cid=conversationId, preferenceGeneration=settingsGeneration;
  const history = await request("/api/chat", {op:"history",conversation:cid});
  if (!authenticated || generation !== historyGeneration || chatAbort || cid!==conversationId) return;
  activeRequest = history.active ?? null;
  setChatBusy(!!activeRequest);
  if(activeRequest&&history.activity)el("chat-activity").textContent=history.activity;
  if(preferenceGeneration===settingsGeneration) {setModel(history.selection);el<HTMLSelectElement>("chat-effort").value=history.effort??"";updateModelLabel();}
  setUsage(history.usage);
  el("messages").replaceChildren();
  for (const message of history.messages ?? []) {
    pushMessage(message.role, message.content+(message.detail?"："+message.detail:""), message.proposal_ids ?? [],message.id);
  }
  if (!el("messages").children.length) {
    const empty = node("div", "", "empty-chat"); empty.append(node("p", "メッセージを入力して対話を開始する。")); el("messages").append(empty);
  }
}
action("conversation-create",async()=>{if(chatAbort)return;conversationId=await request("/api/chat",{op:"conversation_create"});setSidebar(false);await switchView("dialogue");});
async function saveConversationSettings() {
  if(conversationId===null)return;
  settingsGeneration++;
  const payload={op:"conversation_settings",conversation:conversationId,selection:value("chat-model")?JSON.parse(value("chat-model")):null,effort:value("chat-effort")||null};
  settingsQueue=settingsQueue.catch(()=>{}).then(()=>request("/api/chat",payload));
  await settingsQueue;
}
for(const id of ["chat-model","chat-effort"]) el(id).addEventListener("change",()=>{updateModelLabel();void saveConversationSettings().catch(err=>notice(explain(err),true));});
function pretty(data: unknown) { return JSON.stringify(data, null, 2); }
function localTime(value: number) { return new Date(value * 1000).toLocaleString(); }
function button(label: string, fn: () => Promise<void>, cls = "secondary") {
  const b = node("button", label, cls);
  b.type = "button";
  b.addEventListener("click", async () => {
    b.disabled = true;
    try {notice(""); await fn();} catch (err) {notice(explain(err), true);} finally {b.disabled = false;}
  }); return b;
}
const changeNames: Record<string,string> = {define:"コンテナ定義", state:"起動状態", privilege:"権限", access:"サービス接続", message_access:"メッセージ送信", scheduler:"スケジューラー", build:"ビルド", instantiate:"インスタンス生成", destroy_instance:"インスタンス削除", instance_privilege:"個別権限", instance_access:"個別サービス接続", instance_message_access:"個別メッセージ送信",hooks:"構成変更フック"};
const proposalStates: Record<string,string> = {pending:"承認待ち", approved:"承認済み", rejected:"拒否", stale:"失効"};
const privilegeNames: Record<string,string> = {review:"レビューの記録", inspect:"管理用構成の参照", "inspect:design":"設計情報の参照", "events:read":"実行イベントの参照", "events:stream":"実行イベントの購読", instantiate:"インスタンス自律生成", destroy_instance:"インスタンス自律削除","discussion:read":"提案スレッド参照","discussion:comment":"提案スレッドへのコメント","discussion:amend":"提案候補追加","proposal:merge":"候補の意味的統合","remote:read":"配信リポジトリ参照","remote:import":"配信オブジェクトの登録","remote:propose":"配信構成の提案"};
for (const [key, label] of Object.entries(changeNames)) {
  privilegeNames["propose:" + key] = label + "の提案";
  privilegeNames["approve:" + key] = label + "の承認";
}
const privilegeLabel = (p: string) => privilegeNames[p] ? privilegeNames[p] + " (" + p + ")" : p;
const onOff = (v: boolean) => v ? "有効" : "無効";
const runLabel = (v: boolean) => v ? "起動" : "停止";
const kindLabel = (v: string) => v === "task" ? "タスク" : v === "service" ? "サービス" : v;
const endpointNames: Record<string,string> = {"":"なし", admin:"管理 (admin)", user:"対話 (user)", auth:"認証 (auth)"};
const runtimeLabel = (v: string) => ({running:"稼働中", stopped:"停止中", reconciling:"反映中", building:"ビルド中", build_failed:"ビルド失敗", ready:"準備完了", removal_failed:"除去失敗"} as Record<string,string>)[v] ?? v ?? "不明";
function showDetail(title: string, ...children: HTMLElement[]) {
  el("admin-detail-title").textContent = title;
  el("proposal-detail").replaceChildren(...children);
  const panel = el("admin-detail-panel");
  panel.hidden = false; panel.scrollIntoView({block:"start"});
  return el("proposal-detail");
}
function field(label: string, input: HTMLElement) {
  const l = node("label", label); input.setAttribute("aria-label", label); l.append(input); return l;
}
function textInput(v = "", required = true) {
  const input = node("input"); input.value = v; input.required = required; input.spellcheck = false; return input;
}
function area(v = "", required = false) {
  const a = node("textarea"); a.value = v; a.required = required; a.rows = 5; a.spellcheck = false; return a;
}
function selectInput(options: string[], selected: string, label: (v: string) => string = v => v) {
  const select = node("select");
  select.required = true;
  select.replaceChildren(...options.map(v => new Option(label(v), v)));
  select.value = selected;
  return select;
}
function check(label: string, checked: boolean) {
  const input = node("input"); input.type = "checkbox"; input.checked = checked;
  const l = node("label", "", "config-check"); l.append(input, node("span", label)); return {input, label:l};
}
function facts(entries: [string, string][]) {
  const d = node("dl", "", "config-facts");
  for (const [label, val] of entries) d.append(node("dt", label), node("dd", val));
  return d;
}
function textList(items: string[], empty = "なし", ordered = false) {
  if (!items.length) return node("p", empty, "empty");
  const l = node(ordered ? "ol" : "ul", "", "config-list");
  for (const item of items) l.append(node("li", item));
  return l;
}
function fold(title: string, ...children: HTMLElement[]) {
  const d = node("details", "", "config-fold"); d.append(node("summary", title), ...children); return d;
}
function rawDetails(data: unknown) { return fold("JSONを確認", node("pre", pretty(data))); }
function connectionList(entries: string[][]) {
  return textList(entries.map(([from, to]) => from + " → " + to), "許可なし");
}
function scheduleView(settings: Reply|null) {
  if (!settings) return node("p", "無効");
  const div = node("div", "", "config-section");
  div.append(facts([["判断タスク", settings.decider], ["実行間隔", settings.minutes + " 分"]]), node("h4", "対象タスク"), textList(settings.targets));
  return div;
}
const address = (type: string, instance: string) => instance === "default" ? type : type + "/" + instance;
const selectorLabel = (s: Reply) => s.instance ? address(s.type,s.instance) : s.type + "（全インスタンス）";
function manifestView(m: Reply) {
  const div = node("div", "", "config-section");
  div.append(facts([["名前", m.name], ["種類", kindLabel(m.kind)], ["ランタイム", m.runtime],
    ["外部IPネットワーク", onOff(m.network)], ["共有領域（RPC）", onOff(m.shared)], ["共同作業領域 /shared", Object.entries(m.workspace ?? {}).map(([instance,mounts])=>instance+": "+Object.entries(mounts as Reply).map(([path,mode])=>"/shared"+(path?"/"+path:"")+" ("+mode+")").join(", ")).join("; ")||"なし"],
    ["エンドポイント", endpointNames[m.endpoint ?? ""] ?? m.endpoint],
    ["接続イベントの記録", onOff(m.trace_connections ?? true)], ["インスタンス化", onOff(m.instantiable ?? false)]]),
    node("h4", "起動コマンド（引数順）"), textList(m.command, "なし", true),
    node("h4", "ソースファイル"));
  for (const [name, content] of Object.entries<string>(m.files)) div.append(fold(name, node("pre", content)));
  div.append(fold("セキュリティ設計文書", node("pre", m.security)));
  if (m.build) {
    div.append(node("h4", "ビルド"), facts([["HTTPプロキシ", onOff(m.build.network)]]), fold("Containerfile", node("pre", m.build.containerfile)));
    for (const [path, content] of Object.entries<string>(m.build.context)) div.append(fold(path, node("pre",content)));
  }
  if (m.protocol !== undefined) div.append(fold("サービスのプロトコル", node("pre", m.protocol)));
  return div;
}
function snapshotView(snapshot: Reply) {
  const div = node("div", "", "config-section");
  div.append(facts([["起動状態", runLabel(snapshot.running)]]), manifestView(snapshot.manifest),
    node("h4", "権限"), textList(snapshot.privileges.map(privilegeLabel)),
    node("h4", "サービス接続"), connectionList(snapshot.access),
    node("h4", "メッセージ送信"), connectionList(snapshot.messages), rawDetails(snapshot));
  return div;
}
function changeView(change: Reply) {
  const div = node("div", "", "config-section");
  div.append(facts([["操作", changeNames[change.action] ?? change.action]]));
  switch (change.action) {
    case "define": div.append(manifestView(change.manifest)); break;
    case "state": div.append(facts([["コンテナ", change.name], ["起動状態", runLabel(change.running)]])); break;
    case "privilege": div.append(facts([["コンテナ", change.name]]), node("h4", "追加"), textList((change.added ?? change.privileges).map(privilegeLabel)), node("h4","撤回"), textList((change.removed ?? []).map(privilegeLabel))); break;
    case "access": case "message_access": div.append(facts([["送信元", change.from], ["接続先", change.to], ["操作", change.allow ? "許可" : "許可を撤回"]])); break;
    case "scheduler": div.append(scheduleView(change.settings)); break;
    case "hooks": div.append(node("h4","構成確定時の実行先"),textList(change.targets)); break;
    case "instantiate": div.append(facts([["種類",change.type],["インスタンス",change.instance]])); break;
    case "destroy_instance": case "build": div.append(facts([["対象",change.name]])); break;
    case "instance_privilege": div.append(facts([["インスタンス",change.name]]),
      node("h4","個別許可を追加"),textList((change.added_allow??change.allow).map(privilegeLabel)),
      node("h4","個別許可を撤回"),textList((change.removed_allow??[]).map(privilegeLabel)),
      node("h4","個別禁止を追加"),textList((change.added_deny??change.deny).map(privilegeLabel)),
      node("h4","個別禁止を撤回"),textList((change.removed_deny??[]).map(privilegeLabel))); break;
    case "instance_access": case "instance_message_access": div.append(facts([["送信元",selectorLabel(change.from)],["宛先",selectorLabel(change.to)],["操作",change.allow === null ? "個別指定を削除" : change.allow ? "許可" : "禁止"]])); break;
  }
  div.append(rawDetails(change)); return div;
}
let draftChanges: Reply[] = [];
let draftEpoch: number|null = null;
let actualAdminStatus: Reply|null = null;
function draftStatus(status: Reply) {
  const preview = structuredClone(status);
  for (const c of draftChanges) {
    if (c.action === "define") {
      const m = c.manifest;
      const type = {kind:m.kind, runtime:m.runtime, network:m.network, shared:m.shared, workspace:m.workspace, endpoint:m.endpoint, instantiable:m.instantiable, has_build:!!m.build, build_status:m.build?"building":"ready", draft:true};
      if (!preview.types[m.name]) preview.containers[m.name] = {...type, type:m.name, instance:"default", running:false, allow_privileges:[], deny_privileges:[]};
      preview.types[m.name] = {...preview.types[m.name], ...type};
      for (const d of Object.values<Reply>(preview.containers)) if (d.type === m.name) Object.assign(d,type);
    } else if (c.action === "instantiate") {
      preview.containers[address(c.type,c.instance)] = {...preview.types[c.type], type:c.type, instance:c.instance, running:true, allow_privileges:[], deny_privileges:[], draft:true};
    } else if (c.action === "destroy_instance") {
      delete preview.containers[c.name];
    } else if (c.action === "build") {
      preview.types[c.name].build_status = "building";
    } else if (c.action === "hooks") {
      preview.hooks = c.targets;
    } else if (c.action === "instance_privilege") {
      Object.assign(preview.containers[c.name], {allow_privileges:c.allow, deny_privileges:c.deny});
    } else if (c.action === "instance_access" || c.action === "instance_message_access") {
      const key = c.action === "instance_access" ? "instance_access" : "instance_messages";
      preview[key] = preview[key].filter((r:Reply) => JSON.stringify(r.from)!==JSON.stringify(c.from) || JSON.stringify(r.to)!==JSON.stringify(c.to));
      if (c.allow !== null) preview[key].push({from:c.from,to:c.to,allow:c.allow});
    } else if (c.action === "state" && preview.containers[c.name]) {
      preview.containers[c.name].running = c.running; preview.containers[c.name].draft = true;
    } else if (c.action === "privilege") {
      preview.privileges[c.name] = c.privileges;
    } else if (c.action === "access" || c.action === "message_access") {
      const key = c.action === "access" ? "access" : "messages";
      preview[key] = preview[key].filter(([f,t]: string[]) => f !== c.from || t !== c.to);
      if (c.allow) preview[key].push([c.from,c.to]);
    } else if (c.action === "scheduler") preview.scheduler = c.settings;
  }
  return preview;
}
function renderDraft() {
  const panel = el("draft-panel"), rows = el("draft-changes");
  panel.hidden = !draftChanges.length;
  rows.replaceChildren();
  for (const [index, change] of draftChanges.entries()) {
    const title = changeNames[change.action] ?? change.action;
    const item = node("div", "", "config-section");
    item.append(fold(title + " · " + (change.manifest?.name ?? change.name ?? (change.from ? typeof change.from === "object" ? selectorLabel(change.from)+" → "+selectorLabel(change.to) : change.from+" → "+change.to : "")), changeView(change)),
      button("この変更を除く", async () => {draftChanges.splice(index,1); if (!draftChanges.length) draftEpoch = null; renderDraft(); await refreshAdmin();}, "quiet danger"));
    rows.append(item);
  }
}
async function registerChange(change: Reply) {
  const fresh = await admin("status");
  if (!draftChanges.length) {
    draftEpoch = actualAdminStatus?.epoch ?? fresh.epoch;
    if (fresh.epoch !== draftEpoch) throw new Error("構成が変更された。画面を更新してから変更を追加する。");
    el<HTMLInputElement>("draft-title").value = changeNames[change.action] ?? "構成変更";
  }
  if (fresh.epoch !== draftEpoch) throw new Error("構成が変更された。変更セットを確認し直す必要がある。");
  draftChanges.push(change); renderDraft();
  el("admin-detail-panel").hidden = true; el("proposal-detail").replaceChildren();
  await refreshAdmin(); el("draft-panel").scrollIntoView({block:"start"}); notice("変更セットに追加した。");
}
async function submitDraft(direct: boolean) {
  if (!draftChanges.length) return;
  const title = value("draft-title").trim();
  if (!title) throw new Error("タイトルを入力する必要がある。");
  if (direct && !confirm("変更セットをレビューなしに直接適用するか。")) return;
  const result = await admin(direct ? "apply_changes" : "propose", {changes:draftChanges, title, expected_epoch:draftEpoch});
  draftChanges = []; draftEpoch = null; renderDraft(); await refreshAdmin();
  if (direct) notice("変更セットを適用した。");
  else {await showProposal(result); notice("変更セットを提案した。");}
}
action("clear-draft", async () => {if (confirm("変更セットを消去するか。")) {draftChanges = []; draftEpoch = null; renderDraft(); await refreshAdmin();}});
action("apply-draft", () => submitDraft(true));
action("propose-draft", () => submitDraft(false));
function editor(title: string, fields: HTMLElement[], submit: () => Promise<void>) {
  const form = node("form", "", "form config-editor");
  const submitButton = node("button", "変更セットに追加", "primary"); submitButton.type = "submit";
  form.append(...fields, node("p", "変更セットに追加してから、全体を提案または直接適用する。"), submitButton);
  form.addEventListener("invalid", e => {
    const target = e.target as HTMLElement;
    const details = target.closest("details");
    if (details) details.open = true;
  }, true);
  form.addEventListener("submit", async e => {
    e.preventDefault();
    if (submitButton.disabled) return;
    submitButton.disabled = true; notice("");
    try { await submit(); } catch (err) { notice(explain(err), true); }
    finally { submitButton.disabled = false; }
  });
  return showDetail(title, form);
}
function definitionEditor(status: Reply, definition?: Reply) {
  const manifest: Reply = definition?.manifest ?? {name:"", kind:"task", runtime:"", command:[], files:{}, security:"", network:false, shared:false, endpoint:null};
  const name = textInput(manifest.name); name.readOnly = !!definition; name.pattern = "[a-z][a-z0-9\\-]*";
  const kind = selectInput(["task","service"], manifest.kind, kindLabel);
  const image = selectInput(status.runtimes ?? [], manifest.runtime || (status.runtimes ?? [])[0] || "");

  const args = node("div", "", "config-section");
  function addArgument(v = "") {
    const input = textInput(v);
    const row = node("div", "", "config-inline");
    input.setAttribute("aria-label", "コマンド引数");
    row.append(input, button("削除", async () => { row.remove(); }, "quiet")); args.append(row);
  }
  for (const arg of manifest.command) addArgument(arg);
  if (!manifest.command.length) addArgument();
  const files = node("div", "", "config-section");
  function addFile(filename = "", contents = "") {
    const fileName = textInput(filename); fileName.pattern = "[a-zA-Z0-9][a-zA-Z0-9._\\-]*";
    const content = area(contents); content.rows = 10;
    const detail = fold(filename || "ソースファイル", field("ファイル名", fileName), field("内容", content));
    const entry = {detail, fileName, content};
    fileName.addEventListener("input", () => { detail.querySelector("summary")!.textContent = fileName.value || "ソースファイル"; });
    detail.append(button("ファイルを削除", async () => { detail.remove(); }, "quiet danger"));
    files.append(detail); return entry;
  }
  let fileEntries = Object.entries<string>(manifest.files).map(([key, content]) => addFile(key, content));
  const security = area(manifest.security, true);
  const protocol = area(manifest.protocol ?? "");
  const network = check("外部IPネットワーク", manifest.network);
  const shared = check("共有領域（RPC）", manifest.shared);
  const workspaceMount = node("div","","form");
  const mountRows:{row:HTMLElement,instance:HTMLInputElement,path:HTMLInputElement,mode:HTMLSelectElement}[]=[];
  function mountRow(instance="default",subpath="",access="rw") {
    const row=node("div","","config-fields"), i=node("input"), p=node("input"), mode=node("select");
    i.value=instance;p.value=subpath;p.placeholder="空欄は共有領域ルート";mode.append(new Option("読書き","rw"),new Option("読取のみ","ro"));mode.value=access;
    row.append(field("論理インスタンス",i),field("共有サブディレクトリ",p),field("アクセス",mode),button("削除",async()=>row.remove(),"quiet"));
    mountRows.push({row,instance:i,path:p,mode});workspaceMount.append(row);
  }
  workspaceMount.append(node("h4","共同作業領域 /shared"),button("マウントを追加",async()=>mountRow()));
  for(const [instance,mounts] of Object.entries(manifest.workspace??{})) for(const [path,mode] of Object.entries(mounts as Reply)) mountRow(instance,path,mode);
  const trace = check("接続イベントを記録", manifest.trace_connections ?? true);
  const endpoint = selectInput(Object.keys(endpointNames), manifest.endpoint ?? "", v => endpointNames[v]); endpoint.required = false;
  const upload = node("input"); upload.type = "file"; upload.multiple = true;
  upload.addEventListener("change", async () => {
    upload.disabled = true;
    try {
      for (const file of Array.from(upload.files ?? [])) {
        const content = await file.text();
        if (file.name === name.value + ".md") security.value = content;
        else {
          const existing = fileEntries.find(f => f.detail.isConnected && f.fileName.value === file.name);
          if (existing) existing.content.value = content;
          else fileEntries.push(addFile(file.name, content));
        }
      }
      notice("ファイルの内容をフォームに取り込んだ。");
    } catch (err) { notice(explain(err), true); }
    finally { upload.value = ""; upload.disabled = false; }
  });
  const instantiable = check("追加インスタンスの生成・削除を許可",manifest.instantiable ?? false);
  const build = check("承認後にイメージをビルド",!!manifest.build);
  const buildNetwork = check("ビルド時のHTTP(S)プロキシ",manifest.build?.network ?? false);
  const containerfile = area(manifest.build?.containerfile ?? "");
  const buildFiles = node("div");
  const addContextFile = (path="", content="") => {
    const name = textInput(path), value = area(content);
    const row = node("div","", "config-section");
    row.append(field("コンテキスト相対パス",name),field("ファイルの内容",value),
      button("削除",async()=>row.remove(),"quiet"));
    buildFiles.append(row); return {row,name,value};
  };
  const contextEntries = Object.entries<string>(manifest.build?.context ?? {}).map(([path,content])=>addContextFile(path,content));
  const buildUpload = node("input"); buildUpload.type="file"; buildUpload.multiple=true;
  buildUpload.addEventListener("change",async()=>{
    buildUpload.disabled=true;
    try { for (const f of Array.from(buildUpload.files ?? [])) {
      const content=await f.text();
      if (f.name === "Containerfile") containerfile.value=content;
      else { const found=contextEntries.find(e=>e.row.isConnected && e.name.value===f.name);
        if (found) found.value.value=content; else contextEntries.push(addContextFile(f.name,content)); }
    }} catch(e) {notice(explain(e),true);} finally {buildUpload.value="";buildUpload.disabled=!build.input.checked;}
  });
  const buildSection = node("div","","config-section");
  buildSection.append(buildNetwork.label,field("Containerfile（FROMは論理ランタイム名）",containerfile),
    field("ビルドファイルを選択",buildUpload),buildFiles,button("コンテキストファイルを追加",async()=>{contextEntries.push(addContextFile());}));
  const updateBuild=()=>{buildSection.hidden=!build.input.checked; for(const i of buildSection.querySelectorAll<HTMLInputElement|HTMLTextAreaElement>("input,textarea")) i.disabled=buildSection.hidden;};
  build.input.addEventListener("change",updateBuild); updateBuild();
  const protocolField = field("サービスのプロトコル（任意）", protocol);
  function updateKind() {
    const root = name.value === "root";
    kind.disabled = root;
    if (root) kind.value = "task";
    network.input.disabled = kind.value === "task";
    if (network.input.disabled) network.input.checked = false;
    shared.input.disabled = root;
    if (root) shared.input.checked = false;
    protocolField.hidden = kind.value !== "service";
    const validEndpoints = root ? ["admin"] : ["", ...(name.value === "dialogue" && kind.value === "task" ? ["user"] : []),
      ...(name.value === "auth" && kind.value === "service" && !network.input.checked && !shared.input.checked ? ["auth"] : [])];
    const selected = endpoint.value;
    endpoint.replaceChildren(...validEndpoints.map(v => new Option(endpointNames[v],v)));
    endpoint.value = validEndpoints.includes(selected) ? selected : validEndpoints[0];
    endpoint.disabled = root;
    instantiable.input.disabled = ["root","auth","dialogue"].includes(name.value) || !!endpoint.value;
    if (instantiable.input.disabled) instantiable.input.checked = false;
  }
  for (const input of [name,kind,network.input,shared.input]) input.addEventListener(input === name ? "input" : "change", updateKind);
  endpoint.addEventListener("change",updateKind);
  updateKind();
  const grid = node("div", "", "config-fields");
  grid.append(field("名前", name), field("種類", kind), field("ランタイム", image), field("エンドポイント", endpoint));
  const switches = node("div", "", "config-checks"); switches.append(network.label, shared.label, trace.label,instantiable.label,build.label);
  editor(definition ? manifest.name + " の定義を編集" : "コンテナを追加", [
    grid, switches, workspaceMount, buildSection, node("h4", "起動コマンド"), node("p", "実行ファイルと各引数を順に入力する。"),
    args, button("引数を追加", async () => addArgument()), node("h4", "ソースファイル"),
    field("テキストファイルを選択して追加・置換（コンテナ名.md はセキュリティ文書）", upload),
    files, button("ファイルを手入力で追加", async () => { const entry = addFile(); fileEntries.push(entry); entry.detail.open = true; entry.fileName.focus(); }),
    field("セキュリティ設計文書", security), protocolField
  ], async () => {
    if (upload.disabled) throw new Error("ファイルの読み込みが完了していない。");
    const activeFiles = fileEntries.filter(f => f.detail.isConnected);
    const names = activeFiles.map(f => f.fileName.value);
    if (!names.length) throw new Error("ソースファイルを追加する必要がある。");
    if (new Set(names).size !== names.length) throw new Error("ファイル名が重複している。");
    const command = Array.from(args.querySelectorAll("input"), i => i.value);
    if (!command.length) throw new Error("起動コマンドを入力する必要がある。");
    const next: Reply = {...manifest, name:name.value, kind:kind.value, runtime:image.value, command,
      files:Object.fromEntries(activeFiles.map(f => [f.fileName.value, f.content.value])), security:security.value,
      network:network.input.checked, shared:shared.input.checked, endpoint:endpoint.value || null};
    if (manifest.instantiable !== undefined || instantiable.input.checked) next.instantiable=instantiable.input.checked;
    if (build.input.checked) {
      if (buildUpload.disabled) throw new Error("ビルドファイルの読み込みが完了していない。");
      const entries=contextEntries.filter(e=>e.row.isConnected);
      if(!containerfile.value.trim() || entries.some(e=>!e.name.value.trim()) || new Set(entries.map(e=>e.name.value)).size!==entries.length) throw new Error("Containerfileと重複しないコンテキストパスを指定する。");
      next.build={containerfile:containerfile.value,context:Object.fromEntries(entries.map(e=>[e.name.value,e.value.value])),network:buildNetwork.input.checked};
    } else delete next.build;
    if (manifest.trace_connections !== undefined || !trace.input.checked) next.trace_connections = trace.input.checked;
    const mounts:Record<string,Record<string,string>>=Object.create(null);
    for(const row of mountRows.filter(r=>r.row.isConnected)){
      const i=row.instance.value,p=row.path.value;if(!i)throw new Error("論理インスタンスを指定する。");
      mounts[i]??=Object.create(null);if(Object.hasOwn(mounts[i],p))throw new Error("共有パスが重複している。");mounts[i][p]=row.mode.value;
    }
    if(Object.keys(mounts).length||manifest.workspace!==undefined)next.workspace=mounts;else delete next.workspace;
    if (kind.value === "service" && protocol.value.trim()) next.protocol = protocol.value;
    else delete next.protocol;
    if (definition && !definition.draft) {
      const current = await admin("definition", {name:manifest.name});
      if (current?.revision !== definition.revision) throw new Error("定義が変更された。他の変更を上書きしないよう開き直す必要がある。");
    } else if (!definition && Object.hasOwn(draftStatus(await admin("status")).types,name.value)) {
      throw new Error("同じ名前のコンテナが存在する。定義の編集を使用する。");
    }
    await registerChange({action:"define", manifest:next});
  });
}
function stateEditor(name: string, running: boolean) {
  editor(name + " の起動状態", [facts([["現在の設定", runLabel(!running)], ["変更後", runLabel(running)]])],
    () => registerChange({action:"state", name, running}));
}
function privilegeEditor(name: string, current: string[]) {
  const allowed = Object.keys(privilegeNames).filter(p => name === "root" || p.startsWith("propose:") || ["inspect:design","events:read","events:stream","instantiate","destroy_instance","discussion:read","discussion:comment","discussion:amend","proposal:merge","remote:read","remote:import","remote:propose"].includes(p));
  const list = node("div", "", "config-checks");
  const checks = allowed.map(p => { const c = check(privilegeLabel(p), current.includes(p)); list.append(c.label); return {p, input:c.input}; });
  editor(name + " の権限を編集", [list], async () => {
    await registerChange({action:"privilege", name, privileges:checks.filter(c => c.input.checked).map(c => c.p)});
  });
}
function connectionEditor(status: Reply, action: "access"|"message_access", pair?: string[]) {
  const names = Object.keys(status.types).sort();
  const targets = action === "access" ? names.filter(n => status.types[n].kind === "service") : names;
  const from = selectInput(["", ...names], pair?.[0] ?? "", v => v || "選択する");
  const to = selectInput(["", ...targets], pair?.[1] ?? "", v => v || "選択する");
  const allow = selectInput(["allow","revoke"], pair ? "revoke" : "allow", v => v === "allow" ? "許可" : "許可を撤回");
  editor(changeNames[action] + "を変更", [field("送信元", from), field(action === "access" ? "接続先サービス" : "宛先", to), field("変更内容", allow)],
    () => registerChange({action, from:from.value, to:to.value, allow:allow.value === "allow"}));
}
function schedulerEditor(status: Reply) {
  const current = status.scheduler;
  const tasks = Object.keys(status.containers).filter(n => status.containers[n].kind === "task").sort();
  const enabled = check("スケジューラーを有効にする", !!current);
  const decider = selectInput(["", ...tasks], current?.decider ?? "", v => v || "選択する");
  const interval = textInput(current ? String(current.minutes) : ""); interval.type = "number"; interval.min = "1"; interval.step = "1";
  const list = node("div", "", "config-checks");
  const checks = tasks.map(p => { const c = check(p, current?.targets.includes(p) ?? false); list.append(c.label); return {p,input:c.input}; });
  const settings = node("div", "", "config-section");
  settings.append(field("判断タスク", decider), field("実行間隔（分）", interval), node("h4", "対象タスク"), list);
  const update = () => {
    settings.hidden = !enabled.input.checked;
    for (const input of settings.querySelectorAll<HTMLInputElement|HTMLSelectElement>("input,select")) input.disabled = settings.hidden;
  };
  enabled.input.addEventListener("change", update); update();
  editor("スケジューラーを編集", [enabled.label, settings], async () => {
    const targets = checks.filter(c => c.input.checked).map(c => c.p);
    if (enabled.input.checked && !targets.length) throw new Error("対象タスクを選択する必要がある。");
    await registerChange({action:"scheduler", settings:enabled.input.checked ? {decider:decider.value, targets, minutes:Number(interval.value)} : null});
  });
}
function instanceEditor(type:string) {
  const name=textInput(); name.pattern="[a-z][a-z0-9\\-]*";
  editor(type+" のインスタンスを生成",[field("論理インスタンス名",name)],()=>registerChange({action:"instantiate",type,instance:name.value}));
}
function instancePrivileges(name:string,d:Reply) {
  const grid=node("div","","config-section");
  const allowed=Object.keys(privilegeNames).filter(p=>p.startsWith("propose:")||["inspect:design","events:read","events:stream","instantiate","destroy_instance","discussion:read","discussion:comment","discussion:amend","proposal:merge","remote:read","remote:import","remote:propose"].includes(p));
  const entries=allowed.map(p=>{
    const input=selectInput(["inherit","allow","deny"],d.deny_privileges?.includes(p)?"deny":d.allow_privileges?.includes(p)?"allow":"inherit",v=>({inherit:"継承",allow:"許可",deny:"禁止"} as Record<string,string>)[v]);
    grid.append(field(privilegeLabel(p),input)); return {p,input};
  });
  editor(name+" の個別権限",[grid],()=>registerChange({action:"instance_privilege",name,allow:entries.filter(e=>e.input.value==="allow").map(e=>e.p),deny:entries.filter(e=>e.input.value==="deny").map(e=>e.p)}));
}
function instanceConnectionEditor(s:Reply,action:string,rule?:Reply) {
  const options:Reply[]=[];
  for (const type of Object.keys(s.types).sort()) {
    options.push({type});
    for(const d of Object.values<Reply>(s.containers)) if(d.type===type) options.push({type,instance:d.instance});
  }
  const option=(r:Reply)=>JSON.stringify(r);
  const from=selectInput(["",...options.map(option)],rule?option(rule.from):"",v=>v?selectorLabel(JSON.parse(v)):"選択");
  const to=selectInput(["",...options.filter(r=>action!=="instance_access"||s.types[r.type].kind==="service").map(option)],rule?option(rule.to):"",v=>v?selectorLabel(JSON.parse(v)):"選択");
  const allow=selectInput(["allow","deny","inherit"],rule?(rule.allow?"allow":"deny"):"allow",v=>({allow:"許可",deny:"禁止",inherit:"個別指定を削除"} as Record<string,string>)[v]);
  editor(changeNames[action],[field("送信元",from),field("宛先",to),field("操作",allow)],async()=>{
    const f=JSON.parse(from.value),t=JSON.parse(to.value);
    if(!f.instance&&!t.instance) throw new Error("いずれかの対象を個別インスタンスに指定する。");
    await registerChange({action,from:f,to:t,allow:allow.value==="inherit"?null:allow.value==="allow"});
  });
}
async function refreshAdmin() {
  actualAdminStatus = await admin("status");
  const s = draftStatus(actualAdminStatus!);
  const c = el("containers"); c.replaceChildren();
  for (const [name, d] of Object.entries<Reply>(s.types).sort(([a],[b]) => a.localeCompare(b))) {
    const row = node("div", "", "container-row config-container");
    const main = node("div", "", "container-info");
    main.append(node("strong", name), node("p", kindLabel(d.kind) + " · "+runtimeLabel(d.build_status)+(d.draft?" · 下書き":"")));
    if(d.build_result?.error) main.append(node("p",d.build_result.error));
    if(d.build_result?.image) main.append(facts([["ビルド済みイメージID",d.build_result.image]]));
    const privileges: string[] = s.privileges[name] ?? [];
    main.append(fold("種類の権限 (" + privileges.length + ")", textList(privileges.map(privilegeLabel))));
    const actions = node("div", "", "action-row");
    actions.append(button("定義", () => showDefinition(name), "quiet"), button("権限を編集", async () => privilegeEditor(name, privileges), "quiet"));
    if(d.instantiable) actions.append(button("インスタンスを生成",async()=>instanceEditor(name),"quiet"));
    if(d.has_build) actions.append(button("再ビルド",async()=>{editor(name+" のビルド",[node("p","承認済み定義からビルドし直す。")],()=>registerChange({action:"build",name}));},"quiet"));
    if (d.kind === "task" && name !== "root" && actualAdminStatus?.types[name]) actions.append(button("復元履歴", () => showTaskHistory(name), "quiet"));
    for(const [key,i] of Object.entries<Reply>(s.containers).filter(([,i])=>i.type===name)) {
      const entry=node("div","","config-section"), ia=node("div","","action-row");
      entry.append(node("strong",i.instance),node("p","起動設定: "+runLabel(i.running)+" · 実行状態: "+runtimeLabel(s.runtime[key])));
      if(i.generation) entry.append(facts([["実行世代ID",i.generation]]));
      if(key!=="root") ia.append(button(i.running?"停止":"起動",async()=>stateEditor(key,!i.running),"quiet"),button("個別権限",async()=>instancePrivileges(key,i),"quiet"));
      if(d.instantiable) ia.append(button("削除",async()=>{editor(key+" を削除",[node("p","インスタンスと専用 /data を削除する。")],()=>registerChange({action:"destroy_instance",name:key}));},"quiet"));
      entry.append(ia); main.append(entry);
    }
    row.append(main, actions); c.append(row);
  }
  if (!c.children.length) c.append(node("p", "コンテナはまだない。"));
  const configuration = el("configuration"); configuration.replaceChildren();
  for (const [action, entries] of [["access", s.access], ["message_access", s.messages]] as ["access"|"message_access", string[][]][]) {
    const section = node("div", "", "config-section");
    const header = node("div", "", "config-heading");
    header.append(node("h3", changeNames[action]), button("許可を追加", async () => connectionEditor(s, action)));
    section.append(header);
    if (!entries.length) section.append(node("p", "許可なし"));
    for (const pair of entries) {
      const row = node("div", "", "config-inline");
      row.append(node("span", pair[0] + " → " + pair[1]), button("撤回", async () => connectionEditor(s, action, pair), "quiet"));
      section.append(row);
    }
    configuration.append(section);
  }
  for(const [action,entries] of [["instance_access",s.instance_access],["instance_message_access",s.instance_messages]] as [string,Reply[]][]) {
    const section=node("div","","config-section"), header=node("div","","config-heading");
    header.append(node("h3",changeNames[action]),button("個別指定を追加",async()=>instanceConnectionEditor(s,action)));
    section.append(header);
    for(const r of entries) section.append(node("p",selectorLabel(r.from)+" → "+selectorLabel(r.to)+" · "+(r.allow?"許可":"禁止")),button("変更",async()=>instanceConnectionEditor(s,action,r),"quiet"));
    if(!entries.length) section.append(node("p","個別指定なし"));
    configuration.append(section);
  }
  if(Object.keys(s.retired).length) configuration.append(fold("削除処理中",textList(Object.entries<Reply>(s.retired).map(([id,d])=>address(d.type,d.instance)+" · "+runtimeLabel(s.runtime["$retired/"+id]??"reconciling")))));
  const schedule = node("div", "", "config-section");
  const header = node("div", "", "config-heading"); header.append(node("h3", "スケジューラー"), button("編集", async () => schedulerEditor(s)));
  schedule.append(header, scheduleView(s.scheduler)); configuration.append(schedule);
  const hooks = node("div","","config-section");
  hooks.append(node("h3","構成変更フック"),textList(s.hooks ?? []),button("フックを編集",async()=>{
    const checks=Object.entries<Reply>(s.containers).filter(([,d])=>d.kind==="task").map(([n])=>({n,...check(n,(s.hooks ?? []).includes(n))}));
    editor("構成変更フック",[...checks.map(c=>c.label)],()=>registerChange({action:"hooks",targets:checks.filter(c=>c.input.checked).map(c=>c.n)}));
  }));
  configuration.append(hooks);
  const repo=node("div","","config-section");
  repo.append(node("h3","Git構成リポジトリ"),facts([["承認済みコミット",s.head??""]]),
    button("配信リポジトリ",showRemotes), button("シークレット管理",showSecrets));
  configuration.append(repo);
  configuration.append(fold("構成情報のJSONを確認（epoch " + s.epoch + "）", node("pre", pretty(s))));
  const p = el("proposals-list"); p.replaceChildren();
  let proposals;
  try { proposals = await admin("proposals"); }
  catch (err) {
    p.append(node("p", "提案一覧を取得できない: " + explain(err), "empty"));
    return;
  }
  if (!proposals.length) p.append(node("p", "提案はまだない。", "empty"));
  for (const item of proposals) {
    const row = node("div", "", "proposal-row");
    const main = node("div", "", "container-info");
    main.append(node("strong", item.title || item.id), node("p", item.actor + " · " + localTime(item.created)));
    row.append(main, node("span", proposalStates[item.status] ?? item.status, "badge"),
      button("詳細", () => showProposal(item.id))); p.append(row);
  }
}
async function showDefinition(name: string) {
  const queued = draftChanges.filter(c => c.action === "define" && c.manifest.name === name).at(-1);
  const definition = queued ? {manifest:queued.manifest, draft:true, running:draftStatus(actualAdminStatus!).containers[name]?.running ?? false} : await admin("definition", {name});
  if (!definition?.manifest) throw new Error("定義を取得できない。");
  showDetail(name + " の定義", button("定義を編集", async () => definitionEditor(draftStatus(await admin("status")), definition), "primary"),
    facts([["起動設定", runLabel(definition.running)]]), manifestView(definition.manifest), rawDetails(definition));
}
async function showTaskHistory(name: string) {
  const result = await admin("task_history", {name});
  const detail = showDetail(name + " · 構成履歴", node("p", "復元対象は承認済みのタスク構成であり、私有データは保持される。"));
  if (!result.revisions.length) detail.append(node("p", "復元可能な履歴がない。", "empty"));
  for (const revision of result.revisions) {
    const row = node("div", "", "proposal-row");
    row.append(node("span", "epoch " + revision.epoch + " · " + localTime(revision.at)),
      button("確認", () => showTaskRevision(name, revision.epoch)));
    detail.append(row);
  }
}
async function showTaskRevision(name: string, revision: number) {
  const result = await admin("task_revision", {name, revision});
  const comparison = node("div", "", "config-comparison");
  for (const [title, snapshot] of [["現在のタスク構成", result.current], ["復元するタスク構成", result.snapshot]] as [string, Reply][]) {
    const side = node("div", "", "config-section"); side.append(node("h3", title), snapshotView(snapshot)); comparison.append(side);
  }
  const detail = showDetail(name + " · epoch " + revision + " の復元",
    button("履歴に戻る", () => showTaskHistory(name), "quiet"),
    node("p", "タスクの定義・起動状態・権限・通信許可を復元する。私有データや他のコンテナの定義は変更しない。"), comparison);
  detail.append(button("この構成に復元", async () => {
    if (!confirm(name + " を epoch " + revision + " の構成に復元するか。")) return;
    await admin("rollback_task", {name, revision, expected_epoch:result.current_epoch});
    await refreshAdmin(); await showTaskHistory(name); notice("タスク構成を復元した。コンテナの再照合を開始した。");
  }, "primary"));
}
async function showProposal(id: string, commit?:string) {
  sectionTab("admin","proposals");
  const p = await admin("proposal", {id,commit:commit??null});
  if (!p) throw new Error("提案が見つからない。");
  const changes: Reply[] = p.changes;
  const detail = showDetail(p.title ?? "構成変更の提案",
    facts([["提案ID", id], ["状態", proposalStates[p.status] ?? p.status], ["候補コミット",p.commit],["基点",p.base],["状態",p.stale?"要統合":"現在の構成に基づく"]]));
  const versions=selectInput(p.versions.map((v:Reply)=>v.commit),p.commit,v=>{const item=p.versions.find((x:Reply)=>x.commit===v); return v.slice(0,12)+" · "+item.actor+" · "+localTime(item.created);});
  versions.addEventListener("change",()=>void showProposal(id,versions.value));
  detail.append(field("候補バージョン",versions));
  if(p.selected) detail.append(facts([["選択された候補",p.selected]]));
  for (const change of changes) detail.append(changeView(change));
  const displayed = detail.firstChild;
  if (p.status === "pending") {
    const status = await admin("status");
    const before = node("div", "", "config-section");
    if (!p.stale && status.epoch === p.epoch) {
      for (const change of changes) {
        if (change.action === "define" && status.types[change.manifest.name]) {
          const prior = await admin("definition", {name:change.manifest.name});
          if (prior?.manifest) before.append(fold(change.manifest.name + " の変更前の定義", manifestView(prior.manifest)));
        } else if (change.action === "privilege") before.append(fold(change.name + " の変更前の権限",textList((status.privileges[change.name] ?? []).map(privilegeLabel))));
        else if (change.action === "scheduler") before.append(fold("変更前のスケジューラー",scheduleView(status.scheduler)));
      }
      if (detail.firstChild !== displayed) return;
      if (before.children.length) detail.append(before);
    }
  }
  if (detail.firstChild !== displayed) return;
  const required = p.review_required;
  for (const [i,item] of (p.reviews ?? []).entries()) {
    const review = node("div", "", "markdown"); renderMarkdown(review,item.review);
    if(i===p.reviews.length-1) detail.append(node("h4","レビュー"+(item.epoch===p.epoch?"":"（過去の構成）")),review);
    else detail.append(fold("レビュー · "+localTime(item.at),review));
  }
  detail.append(node("h4","議論"));
  for(const item of p.comments ?? []) {
    const body=node("div","","markdown"); renderMarkdown(body,item.body);
    detail.append(node("p",item.actor+" · "+localTime(item.at)+(item.commit?" · "+item.commit.slice(0,12):"")),body);
  }
  const comment=area();
  detail.append(field("コメント",comment),button("送信",async()=>{await admin("thread_comment",{id,commit:p.commit,body:comment.value}); await showProposal(id,p.commit);}));

  if (p.status === "pending") {
    const row = node("div", "", "action-row");
    if (draftChanges.length) row.append(button("下書きをこのスレッドに追加",async()=>{
      await admin("propose",{thread:id,changes:draftChanges,title:value("draft-title").trim()||p.title,expected_epoch:draftEpoch});
      draftChanges=[]; draftEpoch=null; renderDraft(); await refreshAdmin(); await showProposal(id);
    }));
    if (p.stale) {
      row.append(button("現在の構成と統合",async()=>{await mergeWithChoices("merge_proposal",{id,commit:p.commit},async()=>showProposal(id));}));
    } else if (required) {
      const language = textInput("",false); language.placeholder = "例: 日本語";
      const length = textInput("",false); length.placeholder = "例: 要点のみ、詳細";
      detail.append(field("レビュー言語（任意）",language),field("レビューの分量（任意）",length));
      row.append(button("レビューを生成", async () => {await admin("review", {id, commit:p.commit, language:language.value.trim()||null, length:length.value.trim()||null}); await showProposal(id);}));
    } else detail.append(node("p","起動・停止のみのためレビューは不要。"));
    if (!p.stale && ((p.review && p.review_epoch===p.epoch) || !required)) row.append(button("承認", async () => {
      if (!confirm("表示された変更セットを承認するか。")) return;
      const digest = p.review ? Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(p.review))), b => b.toString(16).padStart(2, "0")).join("") : null;
      await admin("decide", {id, commit:p.commit, approve:true, review_digest:digest, expected_epoch:p.epoch}); await refreshAdmin(); await showProposal(id);
    }, "primary"));
    row.append(button("拒否", async () => {if (confirm("提案を拒否するか。")) {await admin("decide",{id,commit:p.commit,approve:false}); await refreshAdmin(); await showProposal(id);}}));
    detail.append(row);
  }
}
async function mergeWithChoices(op:string, args:Reply, complete:(id:string)=>Promise<void>) {
  try { await complete(await admin(op,args)); }
  catch (e) {
    const conflicts=(e as Reply)?.detail?.conflicts;
    if(!Array.isArray(conflicts)) throw e;
    const detail=showDetail("統合の競合を解決",node("p","各項目について、現在の構成と配信・提案のどちらを採用するか選択する。"));
    const inputs=conflicts.map((path:string)=>({path,input:selectInput(["","local","remote"],"",v=>({"":"選択する",local:"現在の構成",remote:"配信・提案"} as Reply)[v])}));
    detail.append(...inputs.map((x:Reply)=>field(x.path,x.input)),button("統合候補を作成",async()=>{
      if(inputs.some((x:Reply)=>!x.input.value)) throw new Error("すべての競合を選択する必要がある。");
      await complete(await admin(op,{...args,resolutions:Object.fromEntries(inputs.map((x:Reply)=>[x.path,x.input.value]))}));
    },"primary"));
  }
}
async function showRemotes() {
  const remotes=await admin("remotes");
  const detail=showDetail("配信リポジトリ");
  const name=textInput(), url=textInput(), ref=textInput("refs/heads/main");
  detail.append(field("登録名",name),field("HTTPS リポジトリ URL",url),field("ブランチ参照",ref),
    button("登録",async()=>{await admin("remote_register",{name:name.value,url:url.value,ref:ref.value}); await showRemotes();},"primary"));
  for(const r of remotes) {
    const section=node("div","","config-section");
    section.append(facts([["名前",r.name],["配信元",r.url],["参照",r.ref],["取得済みコミット",r.commit??"未取得"]]),
      button("取得・更新",async()=>{await admin("remote_fetch",{name:r.name}); await showRemotes();}),
      button("登録解除",async()=>{if(confirm(r.name+" の登録を解除するか。")) {await admin("remote_remove",{name:r.name}); await showRemotes();}}));
    if(r.commit) section.append(button("統合を提案",async()=>{await mergeWithChoices("remote_propose",{name:r.name},async(id)=>{await refreshAdmin(); await showProposal(id);});}),
      button("配信ファイル",async()=>{
        const files=await admin("remote_files",{name:r.name,path:null});
        const selected=selectInput(files,files[0]); const content=node("pre");
        const d=showDetail(r.name+" · 配信ファイル",field("ファイル",selected),content);
        const read=async()=>{content.textContent=await admin("remote_files",{name:r.name,path:selected.value});};
        selected.addEventListener("change",()=>void read()); if(d) await read();
      }));
    detail.append(section);
  }
}
async function showSecrets() {
  const [secrets,status]=await Promise.all([admin("secret_list"),admin("status")]);
  const detail=showDetail("シークレット管理",node("p","値はサービス内に保存し、表示・構成コミット・レビューの対象としない。"));
  const edit=(item?:Reply)=>{
    const name=textInput(item?.name??""); name.disabled=!!item;
    const value=textInput("",false); value.type="password"; value.autocomplete="new-password";
    const options: Reply[] = [...Object.keys(status.types).map(type=>({type})), ...Object.values<Reply>(status.containers).map(d=>({type:d.type,instance:d.instance}))];
    const checks=options.map(c=>({c,...check(c.type+(c.instance?"/"+c.instance:"（全インスタンス）"),(item?.consumers??[]).some((p:Reply)=>p.type===c.type&&p.instance===c.instance))}));
    const d=showDetail(item?item.name+" の編集":"シークレットを登録",field("名前",name),field("値（編集時、空欄は変更しない）",value),node("h4","利用主体"),...checks.map(c=>c.label));
    d.append(button("保存",async()=>{
      const consumers=checks.filter(c=>c.input.checked).map(c=>c.c);
      if(item && !value.value) await admin("secret_consumers",{name:name.value,consumers});
      else {await admin("secret_set",{name:name.value,value:value.value,consumers}); value.value="";}
      await showSecrets();
    },"primary"));
  };
  detail.append(button("新規登録",async()=>edit(),"primary"));
  for(const item of secrets) {
    const section=node("div","","config-section");
    section.append(node("strong",item.name),textList(item.consumers.map((c:Reply)=>c.type+(c.instance?"/"+c.instance:"（全インスタンス）"))),
      button("編集",async()=>edit(item)),button("削除",async()=>{if(confirm(item.name+" を削除するか。")) {await admin("secret_delete",{name:item.name}); await showSecrets();}}));
    detail.append(section);
  }
}
async function showAudit() {
  const a = el("audit-log"); a.hidden = false; a.replaceChildren();
  const generation = ++auditGeneration;
  await auditPage(null, generation);
}
let auditGeneration = 0;
async function auditPage(before: number|null, generation: number) {
  const page = await admin("audit", {before});
  if (!authenticated || generation !== auditGeneration) return;
  const a = el("audit-log");
  a.querySelector("#older-audit")?.remove();
  if (before == null && !page.items.length) a.append(node("p", "監査記録はまだない。"));
  const eventNames: Record<string,string> = {bootstrap:"初期化", proposed:"提案登録", review_recorded:"レビュー記録", rejected:"提案拒否", approved:"提案承認", task_rolled_back:"タスク構成の復元", applied_directly:"直接適用"};
  const auditFields: Record<string,string> = {instance:"インスタンス", id:"提案ID", action:"操作", epoch:"構成epoch", name:"コンテナ", revision:"復元元epoch"};
  for (const entry of page.items) {
    const row = node("div", "", "config-section audit-entry");
    row.append(node("strong", eventNames[entry.event] ?? entry.event), node("p", entry.actor + " · " + localTime(entry.at)),
      facts(Object.entries(entry.detail).map(([key, val]) => [auditFields[key] ?? key, key === "action" ? changeNames[String(val)] ?? String(val) : String(val)])));
    if (entry.detail.id) row.append(button("提案を確認", () => showProposal(entry.detail.id), "quiet"));
    a.append(row);
  }
  if (page.next_before != null) {
    const more = button("過去の監査記録を取得", async () => {
      more.disabled = true;
      try {await auditPage(page.next_before, generation);} finally {more.disabled = false;}
    });
    more.id = "older-audit"; a.append(more);
  }
}
async function refreshProviders(preferred?: string) {
  const [s, credential] = await Promise.all([admin("provider_status"), admin("credential_status")]);
  el("chatgpt-state").textContent = s.chatgpt.connected ? "接続済み" : s.chatgpt.sharing_disabled ? "プラン利用未許可" : "未接続";
  const go = s["opencode-go"];
  el("go-state").textContent = go.reauth_required ? "再ログインが必要" : go.connected ? (go.method === "oauth" ? "OAuth 接続済み" : "APIキー 接続済み") : "未接続";
  el("go-state").title = go.workspace ? "ワークスペース: " + go.workspace : "";
  el("active-model").textContent = s.active ? s.active.provider + " / " + s.active.model : credential.configured ? "APIトークン / " + credential.model : "未選択";
  const chosen = el<HTMLSelectElement>("provider-select");
  if (preferred) chosen.value = preferred;
  else if (!s[chosen.value]?.connected && s.active && s[s.active.provider]?.connected) chosen.value = s.active.provider;
  else if (!s[chosen.value]?.connected && go.connected) chosen.value = "opencode-go";
  else if (!s[chosen.value]?.connected && s.chatgpt.connected) chosen.value = "chatgpt";
  return s;
}
async function refreshProviderModels(preferred?: string) {
  const s = await refreshProviders(preferred);
  const provider = value("provider-select");
  if (s[provider]?.connected) await loadProviderModels(s.active?.provider === provider ? s.active.model : undefined);
  else clearModels();
}
async function switchView(next: string) {
  setSidebar(false);setView(next);
  if (next === "admin") await refreshAdmin();
  if (next === "dialogue") {if (!chatAbort) await refreshHistory();void loadChatModels().catch(err=>notice(explain(err),true));}
  if (next === "workspace") await refreshWorkspace();
  if (next === "providers") await refreshProviderModels();
}
for (const n of document.querySelectorAll<HTMLElement>("[data-view]")) n.addEventListener("click", () => {notice(""); void switchView(n.dataset.view!).catch(e => notice(explain(e), true));});
action("retry", refreshSession);
action("login-form", async () => {
  try {await passkey(initialized ? "login" : "register", {password:value("initial-password").trim()});}
  finally {el<HTMLInputElement>("initial-password").value = "";}
  await refreshSession();
}, true);
action("sudo", async () => {await passkey("sudo"); el<HTMLDetailsElement>("account-menu").open = false; await refreshSession(); notice("管理権限は10分間有効である。");});
action("add-passkey", async () => {if (!sudo) {await passkey("sudo"); await refreshSession();} await passkey("register"); notice("パスキーを追加した。");});
action("logout", async () => {if (activeRequest && chatAbort) await request("/api/chat",{op:"cancel",request_id:activeRequest}).catch(() => {}); await auth("logout"); pendingCallback = ""; el<HTMLInputElement>("callback-url").value = ""; await refreshSession();});
action("refresh-all-events", refreshEvents);
action("older-events", olderEvents);
const providerNames: Record<string,string> = {chatgpt:"ChatGPT", "opencode-go":"OpenCode Go", compatible:"APIトークン"};
async function loadChatModels() {
  const generation = ++chatCatalogGeneration;
  const select = el<HTMLSelectElement>("chat-model");
  const data = await request("/api/chat", {op:"models"});
  if (!authenticated || generation !== chatCatalogGeneration) return;
  const previous = select.value, active = data.default;
  select.replaceChildren(new Option(active ? "既定: " + active.model : "既定のモデル", ""));
  for (const m of data.models) {
    select.append(new Option((providerNames[m.provider] ?? m.provider) + " / " + m.name, JSON.stringify({provider:m.provider, model:m.model})));
  }
  if (previous) setModel(JSON.parse(previous));
  updateModelLabel();
  const failed = Object.entries(data.errors ?? {});
  if (failed.length && view === "dialogue") {
    notice(failed.map(([p, error]) => (providerNames[p] ?? p) + ": " + providerError(error as Reply|string)).join(" / "), true);
  }
}
action("load-chat-models", loadChatModels);
el("chat-form").addEventListener("submit", async event => {
  event.preventDefault();
  if (activeRequest || conversationId===null) return;
  await settingsQueue.catch(()=>{});
  if (activeRequest || conversationId===null) return;
  const input = el<HTMLTextAreaElement>("chat-input"), items = currentAttachments();
  if(items.some(a=>a.state!=="done"))return;
  const content = [input.value.trim(),...items.map(a=>{
    const label=a.file.name.replace(/[\\\[\]\r\n]/g," "),image=/\.(png|jpe?g|gif|webp)$/i.test(a.file.name);
    return (image?"!":"")+"["+label+"](/shared/"+a.path+")";
  })].filter(Boolean).join("\n");
  if (!content) return;
  attachments.delete(conversationId); renderAttachments();
  const selected = value("chat-model"), selection = selected ? JSON.parse(selected) : null;
  activeRequest = crypto.randomUUID();
  chatAbort = new AbortController();
  const own = chatAbort;
  setChatBusy(true);
  input.value = ""; pushMessage("user", content);
  const bubble = pushMessage("assistant", "");
  bubble.parentElement!.hidden = true;
  let text = "", terminal = false;
  try {
    const response = await fetch("/api/chat", {method:"POST", headers:{"Content-Type":"application/json"},
      body:JSON.stringify({conversation:conversationId,text:content, selection, effort:value("chat-effort") || null, request_id:activeRequest, stream:true}), signal:own.signal});
    if (!response.ok || !response.body) throw new Error("request_failed");
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const frame = await reader.read();
      buffer += decoder.decode(frame.value, {stream:!frame.done});
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0,newline); buffer = buffer.slice(newline+1);
        if (!line) continue;
        const item = JSON.parse(line);
        if (!authenticated || chatAbort !== own) return;
        if (item.event === "activity") el("chat-activity").textContent = item.title;
        if (item.event === "usage") setUsage(item.usage);
        if (item.event === "text" || item.event === "delta") {
          text = item.event === "text" ? item.text : text + item.text;
          bubble.parentElement!.hidden = !text;
          renderMarkdown(bubble,text,false); scrollMessages();
        }
        if (item.event === "result") {
          terminal = true;
          if (item.response.error) throw Object.assign(new Error(item.response.error),{detail:item.response.detail});
          const answer = item.response.ok;
          text = answer.text;setUsage(answer.usage);
          bubble.parentElement!.hidden = false; renderMarkdown(bubble,text);
          if (!selection && answer.model) {el<HTMLSelectElement>("chat-model").options[0].text = "既定: " + answer.model.model;updateModelLabel();}
          for (const id of answer.proposal_ids ?? []) bubble.parentElement!.insertBefore(button("提案を確認 · " + id, async () => {await switchView("admin"); await showProposal(id);}),bubble.parentElement!.querySelector(".message-tools"));
        }
      }
      if (frame.done) break;
    }
    if (!terminal) throw new Error("container_response_closed");
  } catch (err) {
    if (authenticated && chatAbort === own) {
      if (!text) bubble.parentElement?.remove();
      pushMessage("error", err instanceof Error && err.name === "AbortError" ? "generation_cancelled" : explain(err));
    }
  } finally {
    if (chatAbort === own) {
      chatAbort = null; activeRequest = null; setChatBusy(false);
      if (authenticated) await refreshHistory().catch(err => notice(explain(err),true));
    }
  }
});
action("stop-chat", async () => {
  if (!activeRequest) return;
  try {await request("/api/chat", {op:"cancel", conversation:conversationId, request_id:activeRequest}); }
  catch (err) {if (chatAbort) chatAbort.abort(); else throw err;}
  if (!chatAbort) {activeRequest = null; setChatBusy(false); await refreshHistory();}
});
action("clear-history", async () => {
  if (!confirm("対話履歴を消去するか。")) return;
  await request("/api/chat", {op:"clear_history",conversation:conversationId}); await refreshHistory();
});
let workspacePath = "";
async function showPreview(path:string) {
  const target=el("workspace-preview");target.hidden=false;
  const panel=node("div","","preview-panel"), body=node("div");
  panel.append(node("strong","/shared/"+path),button("閉じる",async()=>{target.hidden=true;target.replaceChildren();},"quiet"),body);
  target.replaceChildren(panel);body.textContent="読み込み中";
  try {previewFile(body,await readShared("/shared/"+path),path);}catch(err){body.textContent=explain(err);}
}
async function refreshWorkspace() {
  const rows = await request("/api/chat", {op:"workspace_list", path:workspacePath});
  const list = el("workspace-files"); list.replaceChildren();
  el("workspace-path").textContent = "/shared" + (workspacePath ? "/" + workspacePath : "");
  el<HTMLButtonElement>("workspace-up").disabled = !workspacePath;
  for (const entry of rows) {
    const path = workspacePath ? workspacePath + "/" + entry.name : entry.name;
    const row = node("div", "", "container-row");
    row.append(node("span", entry.name + (entry.directory ? "/" : " · " + entry.size.toLocaleString() + " B")));
    if(entry.directory) row.append(button("開く",async()=>{workspacePath=path;await refreshWorkspace();}));
    else row.append(button("表示",async()=>showPreview(path)),button("ダウンロード",async()=>{
      const bytes=await readShared("/shared/"+path);
      const url=URL.createObjectURL(new Blob([bytes], {type:"application/octet-stream"}));
      const link=node("a");link.href=url;link.download=entry.name;document.body.append(link);link.click();link.remove();
      setTimeout(()=>URL.revokeObjectURL(url),0);
    }));
    list.append(row);
  }
  if (!rows.length) list.append(node("p", "ファイルはない。"));
}
action("refresh-workspace", refreshWorkspace);
el("workspace-up").addEventListener("click", () => {
  workspacePath = workspacePath.split("/").slice(0,-1).join("/");
  void refreshWorkspace().catch(err => notice(explain(err),true));
});
function uploadFile(file:File,path:string,report:(message:string)=>void,signal:AbortSignal):Promise<void> {
  return new Promise((resolve,reject)=>{
    const reader=new FileReader(), xhr=new XMLHttpRequest();
    const abort=()=>{if(reader.readyState===FileReader.LOADING)reader.abort();xhr.abort(); finish(new Error("アップロードを中止した。"));};
    const finish=(err?:Error)=>{signal.removeEventListener("abort",abort);err?reject(err):resolve();};
    if(signal.aborted){finish(new Error("アップロードを中止した。"));return;}
    signal.addEventListener("abort",abort,{once:true});
    report("読み込み中");
    reader.onerror=()=>finish(reader.error??new Error("ファイルを読み込めない。"));
    reader.onload=()=>{
      if(signal.aborted)return;
      xhr.open("POST","/api/chat");
      xhr.setRequestHeader("Content-Type","application/json");
      xhr.upload.onprogress=e=>report(e.lengthComputable?"転送中 "+Math.floor(100*e.loaded/e.total)+"%":"転送中");
      xhr.upload.onload=()=>report("保存結果を待機中");
      xhr.onerror=()=>finish(new Error("通信に失敗した。"));
      xhr.onabort=()=>finish(new Error("アップロードを中止した。"));
      xhr.onload=()=>{
        try {
          const response=JSON.parse(xhr.responseText);
          if(xhr.status<200||xhr.status>=300||response.error)throw Object.assign(new Error(response.error??"HTTP "+xhr.status),{detail:response.detail});
          if(response.ok!==true)throw new Error("container_response_invalid");
          finish();
        }catch(err){finish(err instanceof SyntaxError?new Error("HTTP "+xhr.status+"：不正な応答"):err as Error);}
      };
      try {xhr.send(JSON.stringify({op:"workspace_put",path,data:String(reader.result).split(",",2)[1]}));}
      catch(err){finish(err instanceof Error?err:new Error(String(err)));}
    };
    reader.readAsDataURL(file);
  });
}
type Attachment={file:File,path:string,state:"uploading"|"done"|"error",status:string,controller:AbortController};
const attachments=new Map<number,Attachment[]>();
function currentAttachments(){return conversationId===null?[]:attachments.get(conversationId)??[];}
function updateSendButton(){
  el<HTMLButtonElement>("send-chat").disabled=!!activeRequest||currentAttachments().some(a=>a.state!=="done");
}
function renderAttachments(){
  const items=currentAttachments(), status=el("attachment-status");
  status.hidden=!items.length;status.replaceChildren();
  for(const a of items){
    const chip=node("div","","attachment-chip"), icon=node("span","","file-icon");setIcon(icon,"file");
    const caption=node("div","","attachment-description");caption.append(node("strong",a.file.name),node("span",a.status,a.state==="error"?"error":""));
    const remove=button("",async()=>{a.controller.abort();const i=items.indexOf(a);if(i>=0)items.splice(i,1);renderAttachments();},"icon-button");
    remove.title="添付を取り除く";remove.setAttribute("aria-label","添付を取り除く "+a.file.name);setIcon(remove,"close");
    chip.append(icon,caption,remove);status.append(chip);
  }
  updateSendButton();
}
function clearAttachments(){
  for(const items of attachments.values())for(const a of items)a.controller.abort();
  attachments.clear();renderAttachments();
}
el("chat-attachment-open").addEventListener("click",()=>el<HTMLInputElement>("chat-attachment").click());
el<HTMLInputElement>("chat-attachment").addEventListener("change",()=>{
  const input=el<HTMLInputElement>("chat-attachment"),cid=conversationId;
  if(cid===null||activeRequest){input.value="";return;}
  const items=attachments.get(cid)??[];attachments.set(cid,items);
  for(const file of Array.from(input.files??[])){
    const a:Attachment={file,path:"attachment/"+crypto.randomUUID()+"-"+encodeURIComponent(file.name).replace(/[()]/g,c=>c==="("?"%28":"%29"),state:"uploading",status:"読み込み中",controller:new AbortController()};
    items.push(a);
    void uploadFile(file,a.path,status=>{a.status=status;if(conversationId===cid)renderAttachments();},a.controller.signal)
      .then(()=>{a.state="done";a.status="添付済み";},err=>{a.state="error";a.status=explain(err);})
      .finally(()=>{if(conversationId===cid)renderAttachments();});
  }
  input.value="";renderAttachments();
});
const workspaceInput=el<HTMLInputElement>("workspace-upload"), workspaceSubmit=el<HTMLButtonElement>("workspace-upload-submit");
let workspaceTransfer:AbortController|null=null;
workspaceInput.addEventListener("change",()=>{
  const files=Array.from(workspaceInput.files??[]);workspaceSubmit.disabled=!files.length;
  el("upload-status").replaceChildren(...files.map(f=>node("div",f.name+" · "+f.size.toLocaleString()+" B")));
});
el("workspace-upload-cancel").addEventListener("click",()=>workspaceTransfer?.abort());
workspaceSubmit.addEventListener("click",async()=>{
  if(workspaceTransfer)return;
  const files=Array.from(workspaceInput.files??[]),path=workspacePath,status=el("upload-status"),transfer=new AbortController();
  workspaceTransfer=transfer;workspaceInput.disabled=workspaceSubmit.disabled=true;el("workspace-upload-cancel").hidden=false;status.replaceChildren();
  try {
    for(const file of files){
      if(transfer.signal.aborted)break;
      const item=node("div",file.name);status.append(item);
      try {
        await uploadFile(file,path?path+"/"+file.name:file.name,message=>{item.textContent=file.name+"： "+message;},transfer.signal);
        item.textContent=file.name+"：アップロード完了";
      }catch(err){item.textContent=file.name+"：失敗 — "+explain(err);item.classList.add("error");}
    }
    await refreshWorkspace().catch(err=>status.append(node("p",explain(err))));
    refreshWidgets(el("messages"),readShared);
  }finally{
    workspaceTransfer=null;workspaceInput.disabled=false;workspaceInput.value="";workspaceSubmit.disabled=true;el("workspace-upload-cancel").hidden=true;
  }
});
action("refresh-admin", refreshAdmin);
action("define-container", async () => definitionEditor(draftStatus(await admin("status"))));
action("close-admin-detail", async () => { el("admin-detail-panel").hidden = true; el("proposal-detail").replaceChildren(); });
action("proposal-form", async () => {
  const data = JSON.parse(value("proposal-json"));
  const changes = Array.isArray(data) ? data : data.changes ?? [data];
  if (!draftChanges.length) {draftEpoch = (await admin("status")).epoch; el<HTMLInputElement>("draft-title").value = data.title ?? "構成変更";}
  for (const change of changes) draftChanges.push(change);
  renderDraft(); await refreshAdmin(); el("draft-panel").scrollIntoView({block:"start"});
}, true);
action("show-audit", showAudit);
action("refresh-providers", () => refreshProviderModels());
action("oauth-start", async () => {
  const {url} = await admin("oauth_begin");
  el<HTMLInputElement>("callback-url").value = "";
  pendingCallback = "";
  const u = new URL(url);
  if (u.protocol !== "https:" || u.hostname !== "auth.openai.com") throw new Error("認証URLが不正である。");
  const link = el<HTMLAnchorElement>("oauth-link"); link.href = url; link.hidden = false;
  notice("認証ページを開く。ブラウザが127.0.0.1に接続できない場合は、アドレス欄の完全なURLをコピーして貼り付ける。");
});
async function finishCallback() {
  const input = el<HTMLInputElement>("callback-url"); const callback = input.value.trim();
  try { await admin("oauth_finish", {callback}); }
  catch (error) {
    // A consumed code cannot be retried. Keep the input only for correctable callback errors or sudo.
    const code = error instanceof Error ? error.message : "";
    if (!["sudo_required", "chatgpt_invalid_callback", "chatgpt_invalid_state", "chatgpt_missing_code", "chatgpt_missing_client"].includes(code)) {
      input.value = ""; pendingCallback = ""; el("oauth-link").hidden = true;
    }
    await refreshProviders().catch(() => {});
    throw error;
  }
  input.value = ""; pendingCallback = ""; el("oauth-link").hidden = true;
  notice("ChatGPTの認証を登録した。");
  await refreshProviderModels("chatgpt").catch(err => notice("認証登録済み。モデル一覧の取得に失敗した: " + explain(err), true));
}
action("callback-form", finishCallback, true);
function closeGoPanel() {
  window.clearTimeout(goTimer);
  goAttempt = null;
  el("go-auth-panel").hidden = true;
  el<HTMLInputElement>("go-code").value = "";
  el<HTMLAnchorElement>("go-oauth-link").removeAttribute("href");
}
function scheduleGoPoll(id: string, seconds: number) {
  window.clearTimeout(goTimer);
  goTimer = window.setTimeout(() => void pollGo(id), Math.max(1, seconds) * 1000);
}
async function pollGo(id: string) {
  if (!authenticated || goAttempt !== id) return;
  try {
    const result = await admin("go_oauth_poll", {id});
    if (goAttempt !== id) return;
    if (result.state === "pending") {
      el("go-auth-status").textContent = "ブラウザでの承認とワークスペース選択を待機中";
      scheduleGoPoll(id, result.retry_after);
    } else if (result.state === "connected") {
      closeGoPanel();
      clearModels();
      notice("OpenCode GoのOAuth認証を登録した。利用するモデルを選択できる。");
      await refreshProviderModels("opencode-go").catch(err => notice(explain(err), true));
    } else {
      throw new Error("go_authorization_failed");
    }
  } catch (err) {
    if (goAttempt !== id) return;
    const code = err instanceof Error ? err.message : "";
    if (code === "sudo_required") {
      el("go-auth-status").textContent = "管理権限を再認証した後、もう一度ログインを開始する。";
      return;
    }
    closeGoPanel();
    notice(explain(err), true);
  }
}
action("go-oauth-start", async () => {
  window.clearTimeout(goTimer);
  const a = await admin("go_oauth_begin");
  const url = new URL(a.url);
  if (url.origin !== "https://opencode.ai" || url.pathname.replace(/\/$/, "") !== "/console/device") throw new Error("go_invalid_authorization");
  goAttempt = a.id;
  el<HTMLInputElement>("go-code").value = a.user_code;
  el<HTMLAnchorElement>("go-oauth-link").href = url.href;
  el("go-auth-panel").hidden = false;
  el("go-auth-status").textContent = "確認コードをブラウザで照合し、Go契約のワークスペースを選択する。";
  scheduleGoPoll(a.id, a.retry_after);
});
action("go-oauth-cancel", async () => {
  const id = goAttempt;
  if (!id) return;
  window.clearTimeout(goTimer);
  const result = await admin("go_oauth_cancel", {id});
  closeGoPanel();
  await refreshProviders();
  notice(result.cancelled ? "認証を中止した。" : "認証処理は終了している。");
});
action("go-form", async () => {
  const key = el<HTMLInputElement>("go-key");
  try {await admin("go_connect", {key:key.value});} finally {key.value = "";}
  closeGoPanel();
  clearModels();
  notice("OpenCode GoのAPIキーを登録した。");
  await refreshProviderModels("opencode-go");
}, true);
for (const b of document.querySelectorAll<HTMLButtonElement>("[data-disconnect]")) b.addEventListener("click", async () => {
  if (!confirm("登録された認証情報を削除するか。")) return;
  b.disabled = true;
  try {
    const result = await admin("provider_disconnect", {provider:b.dataset.disconnect});
    if (b.dataset.disconnect === "opencode-go") closeGoPanel();
    clearModels();
    await refreshProviderModels();
    notice(b.dataset.disconnect === "opencode-go" && !result.remote_revoked ? "Curatorium側の接続を解除した。必要ならConsoleでも認証を取り消す。" : "接続を解除した。");
  } catch (err) {notice(explain(err),true);} finally {b.disabled = false;}
});
function clearModels() {
  providerCatalogGeneration++;
  el("model-select").replaceChildren(new Option("モデルを取得する", ""));
}
async function loadProviderModels(defaultModel?: string) {
  const provider = value("provider-select");
  const select = el<HTMLSelectElement>("model-select");
  const previous = defaultModel ?? select.value;
  clearModels();
  const generation = providerCatalogGeneration;
  select.replaceChildren(new Option("取得中…", ""));
  const current = () => authenticated && generation === providerCatalogGeneration && provider === value("provider-select");
  let rows;
  try { rows = await admin("provider_models", {provider}); }
  catch (err) {
    if (!current()) return;
    select.replaceChildren(new Option("取得失敗", ""));
    throw err;
  }
  if (!current()) return;
  if (!rows.length) {
    select.replaceChildren(new Option("利用可能なモデルがない", ""));
    return;
  }
  select.replaceChildren(new Option("モデルを選択", ""));
  for (const m of rows) select.append(new Option(m.name + " (" + m.id + ")", m.id));
  if (Array.from(select.options).some(o => o.value === previous)) select.value = previous;
}
el("provider-select").addEventListener("change", () => {
  notice("");
  void loadProviderModels("").catch(err => notice(explain(err), true));
});
action("load-models", () => loadProviderModels());
action("model-form", async () => {await admin("provider_select", {provider:value("provider-select"), model:value("model-select")}); await refreshProviders(); notice("利用モデルを設定した。");}, true);
action("api-form", async () => {const token = el<HTMLInputElement>("api-token"); try {await admin("credential_set", {endpoint:value("api-endpoint"), model:value("api-model"), token:token.value});} finally {token.value = "";} await refreshProviders(); notice("APIトークンを登録した。");}, true);
void refreshSession();
setInterval(() => { if (authenticated) void refreshSession(); }, 30000);

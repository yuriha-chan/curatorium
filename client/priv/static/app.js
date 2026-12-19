"use strict";
const el = (id) => document.getElementById(id);
const value = (id) => el(id).value;
function node(tag, content = "", cls = "") {
    const n = document.createElement(tag);
    n.textContent = content;
    if (cls)
        n.className = cls;
    return n;
}
function notice(text, error = false) {
    const n = el("notice");
    n.hidden = !text;
    n.textContent = text;
    n.classList.toggle("error", error);
}
const errorLabels = {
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
    rate_limited: "実行回数の上限に達した。しばらく待って再試行する。",
    authentication_failed: "パスキーの検証に失敗した。",
    invalid_tool_call: "ツール要求の形式が不正である。実行せずに終了した。",
    unexpected_tool_call: "ツールを指定していない推論でツール要求が返された。",
    invalid_tools: "ツール定義が不正である。",
    tool_limit: "この応答で実行できるツールの回数に達した。",
    conversation_busy: "この会話は応答を作成中である。",
    model_route_changed: "モデル接続が変更された。再度指示する。",
    model_not_available: "利用できないモデルである。",
    invalid_model: "モデル選択が不正である。",
    protocol_not_supported: "この接続ではResponses APIを利用できない。",
    context_transport_limit: "会話コンテキストがコンテナ間通信のフレーム上限を超えた。履歴は削除していない。",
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
function explain(err) {
    const s = err instanceof Error ? err.message : String(err);
    return errorLabels[s] ?? s;
}
function providerError(result) {
    const code = typeof result === "string" ? result : result.error;
    const status = typeof result === "string" ? null : result.status;
    const detail = typeof result === "string" ? null : result.provider_error;
    return (errorLabels[code] ?? code) + (Number.isInteger(status) ? " (HTTP " + status +
        (detail ? ", " + detail : "") + ")" : "");
}
async function request(path, body) {
    const r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const result = await r.json();
    if (!r.ok || result.error) {
        const code = result.error ?? "request_failed";
        if (Number.isInteger(result.status))
            throw new Error(providerError(result));
        throw new Error(code);
    }
    return result.ok;
}
const auth = (op, fields = {}) => request("/api/auth", { op, ...fields });
const admin = (op, fields = {}) => request("/api/admin", { op, ...fields });
function action(id, fn, submit = false) {
    el(id).addEventListener(submit ? "submit" : "click", async (e) => {
        e.preventDefault();
        const target = el(id), buttons = target instanceof HTMLButtonElement ? [target] : Array.from(target.querySelectorAll("button"));
        if (buttons.some(b => b.disabled))
            return;
        buttons.forEach(b => b.disabled = true);
        try {
            notice("");
            await fn();
        }
        catch (err) {
            notice(explain(err), true);
        }
        finally {
            buttons.forEach(b => b.disabled = false);
        }
    });
}
function decode(s) {
    const binary = atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
    const data = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++)
        data[i] = binary.charCodeAt(i);
    return data.buffer;
}
function encode(ab) {
    return btoa(Array.from(new Uint8Array(ab), n => String.fromCharCode(n)).join("")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
async function passkey(purpose, fields = {}) {
    if (!window.PublicKeyCredential || !navigator.credentials)
        throw new Error("このブラウザまたは接続ではパスキーを利用できない。");
    const { id, options } = await auth(purpose + "_begin", fields);
    const publicKey = { ...options, challenge: decode(options.challenge) };
    for (const key of ["allowCredentials", "excludeCredentials"]) {
        if (options[key])
            publicKey[key] = options[key].map((x) => ({ ...x, id: decode(x.id) }));
    }
    let credential;
    let response;
    if (purpose === "register") {
        publicKey.user = { ...options.user, id: decode(options.user.id) };
        credential = await navigator.credentials.create({ publicKey });
        if (!credential)
            throw new Error("パスキーの登録が中断された。");
        const r = credential.response;
        response = { clientDataJSON: encode(r.clientDataJSON), attestationObject: encode(r.attestationObject) };
    }
    else {
        credential = await navigator.credentials.get({ publicKey });
        if (!credential)
            throw new Error("パスキー認証が中断された。");
        const r = credential.response;
        response = { clientDataJSON: encode(r.clientDataJSON), authenticatorData: encode(r.authenticatorData),
            signature: encode(r.signature), userHandle: r.userHandle ? encode(r.userHandle) : null };
    }
    await auth(purpose + "_finish", { id, credential: { id: credential.id, rawId: encode(credential.rawId), type: credential.type, response, clientExtensionResults: credential.getClientExtensionResults() } });
}
let initialized = false, authenticated = false, sudo = false, view = "dialogue";
let events = [], stream = null, activityGeneration = 0;
let historyMessages = [];
let conversation = null;
let chatCatalogGeneration = 0, providerCatalogGeneration = 0;
const titles = { dialogue: "対話", activity: "実行イベント", admin: "構成管理", providers: "LLM接続" };
let pendingCallback = "";
let goAttempt = null;
let goTimer;
if (location.hash.startsWith("#oauth=")) {
    try {
        pendingCallback = decodeURIComponent(location.hash.slice(7).replace(/\+/g, "%20"));
    }
    catch { }
    history.replaceState(null, "", location.pathname);
}
function setView(next) {
    const enteringDialogue = el("dialogue-view").hidden && authenticated && next === "dialogue";
    if (view !== next)
        el("account-menu").open = false;
    view = next;
    document.body.dataset.view = authenticated ? next : "login";
    el("login-view").hidden = authenticated;
    for (const k of Object.keys(titles))
        el(k + "-view").hidden = !authenticated || k !== next;
    el("page-title").textContent = authenticated ? titles[next] : "接続";
    for (const button of document.querySelectorAll("[data-view]")) {
        const selected = button.dataset.view === next;
        button.classList.toggle("selected", selected);
        if (selected)
            button.setAttribute("aria-current", "page");
        else
            button.removeAttribute("aria-current");
    }
    if (enteringDialogue)
        requestAnimationFrame(scrollMessages);
}
async function refreshSession() {
    const wasAuthenticated = authenticated;
    try {
        const s = await request("/api/session");
        initialized = s.initialized;
        authenticated = s.authenticated;
        sudo = s.sudo;
        el("login-title").textContent = initialized ? "パスキーでログイン" : "Curatoriumを初期化";
        el("login-description").textContent = initialized ? "登録済みのパスキーで接続する。" : "CLIに表示された初期化パスワードで最初のパスキーを登録する。";
        el("init-label").hidden = initialized;
        el("login-button").disabled = false;
        el("login-button").textContent = initialized ? "パスキーでログイン" : "パスキーを登録";
        el("retry").hidden = true;
    }
    catch (err) {
        authenticated = false;
        sudo = false;
        el("login-title").textContent = "authサービスに接続できない";
        el("login-description").textContent = explain(err);
        el("login-button").disabled = true;
        el("retry").hidden = false;
    }
    el("navigation").hidden = el("account-menu").hidden = !authenticated;
    const state = authenticated ? (sudo ? "管理権限 有効" : "認証済み") : "未認証";
    el("session-status").textContent = state;
    el("auth-indicator").replaceChildren(node("span", "", "dot"), node("span", state));
    el("sudo").textContent = sudo ? "管理権限を更新" : "管理権限を有効化";
    setView(view);
    if (authenticated && !wasAuthenticated) {
        void refreshEvents();
        if (!pendingCallback) {
            if (view === "dialogue")
                void loadChatModels().catch(err => notice(explain(err), true));
            else if (view === "providers")
                void refreshProviderModels().catch(err => notice(explain(err), true));
        }
        if (pendingCallback) {
            setView("providers");
            el("callback-url").value = pendingCallback;
            if (sudo) {
                try {
                    await finishCallback();
                }
                catch (err) {
                    notice(explain(err), true);
                }
            }
            else
                notice("管理権限を有効化してから認証を完了する。");
        }
    }
    else if (!authenticated) {
        chatCatalogGeneration++;
        providerCatalogGeneration++;
        clearModels();
        closeGoPanel();
        stream?.close();
        stream = null;
        activityGeneration++;
        events = [];
        renderEvents();
        historyMessages = [];
        conversation = null;
        el("chat-model").replaceChildren(new Option("既定のモデル", ""));
        el("messages").replaceChildren();
    }
}
const labels = { change_proposed: "構成変更を提案", change_approved: "構成変更を承認", change_rejected: "構成変更を拒否", task_rolled_back: "タスク構成を復元", activity: "タスクの進行" };
function renderEvents() {
    const ids = new Set(events.map(e => e.id));
    const children = new Map();
    for (const event of events) {
        const parent = event.parent !== null && ids.has(event.parent) && event.parent < event.id ? event.parent : null;
        if (!children.has(parent))
            children.set(parent, []);
        children.get(parent).push(event);
    }
    function make(e) {
        const descendants = children.get(e.id);
        const item = node(descendants?.length ? "details" : "div", "", "event");
        item.dataset.eventId = String(e.id);
        if (item instanceof HTMLDetailsElement)
            item.open = true;
        const row = node(descendants?.length ? "summary" : "div", "", "event-row");
        const symbol = node("span", e.state === "error" ? "!" : e.state === "start" ? "○" : "✓", "event-symbol");
        const body = node("span", "", "event-body");
        body.append(node("span", e.title ?? labels[e.kind] ?? e.kind, "event-title"), node("span", [e.actor, e.related, new Date(e.at * 1000).toLocaleTimeString()].filter(Boolean).join(" · "), "event-meta"));
        row.append(symbol, body);
        item.append(row);
        if (descendants?.length) {
            const branch = node("div", "", "event-children");
            descendants.forEach(d => branch.append(make(d)));
            item.append(branch);
        }
        return item;
    }
    for (const target of [el("full-event-tree")]) {
        const closed = new Set(Array.from(target.querySelectorAll("details:not([open])")).map(x => x.dataset.eventId));
        target.replaceChildren();
        const roots = children.get(null) ?? [];
        if (!roots.length)
            target.append(node("p", "実行イベントはまだない。", "empty"));
        else
            roots.slice().reverse().forEach(e => target.append(make(e)));
        target.querySelectorAll("details").forEach(d => { if (closed.has(d.dataset.eventId))
            d.open = false; });
    }
}
async function refreshEvents() {
    const generation = ++activityGeneration;
    stream?.close();
    stream = null;
    let cursor = events.at(-1)?.id ?? 0;
    let read = false;
    try {
        const data = await request("/api/events");
        if (generation !== activityGeneration || !authenticated)
            return;
        events = data;
        cursor = events.at(-1)?.id ?? 0;
        renderEvents();
        read = true;
    }
    catch (err) {
        if (generation === activityGeneration)
            el("stream-status").textContent = explain(err);
    }
    if (generation !== activityGeneration || !authenticated)
        return;
    const s = new EventSource("/api/events/stream?after=" + cursor);
    stream = s;
    s.onopen = () => { el("stream-status").textContent = "リアルタイム更新中"; };
    s.onmessage = ev => {
        const item = JSON.parse(ev.data);
        if (!events.some(e => e.id === item.id)) {
            events.push(item);
            events = events.slice(-500);
            renderEvents();
        }
    };
    s.addEventListener("denied", e => {
        s.close();
        const result = JSON.parse(e.data);
        el("stream-status").textContent = explain(result.error);
    });
    s.onerror = () => { el("stream-status").textContent = read ? "ストリームの再接続待ち" : "イベント取得権限・接続を確認"; };
}
function scrollMessages() {
    const m = el("messages");
    m.scrollTop = m.scrollHeight;
}
function fitViewport() {
    const m = el("messages");
    const atBottom = m.scrollHeight - m.scrollTop - m.clientHeight < 48;
    const height = window.visualViewport?.height;
    if (height && window.visualViewport?.scale === 1)
        document.documentElement.style.setProperty("--viewport-height", height + "px");
    else
        document.documentElement.style.removeProperty("--viewport-height");
    if (atBottom && view === "dialogue")
        requestAnimationFrame(scrollMessages);
}
window.visualViewport?.addEventListener("resize", fitViewport);
window.addEventListener("resize", fitViewport);
fitViewport();
function pushMessage(role, content) {
    el("messages").querySelector(".empty-chat")?.remove();
    const row = node("div", "", "message " + role);
    row.append(node("span", role === "user" ? "あなた" : role === "assistant" ? "Curatorium" : "エラー", "message-role"), node("div", content, "bubble"));
    const m = el("messages");
    m.append(row);
    scrollMessages();
}
function pretty(data) { return JSON.stringify(data, null, 2); }
function localTime(value) { return new Date(value * 1000).toLocaleString(); }
function button(label, fn, cls = "secondary") {
    const b = node("button", label, cls);
    b.type = "button";
    b.addEventListener("click", async () => {
        b.disabled = true;
        try {
            notice("");
            await fn();
        }
        catch (err) {
            notice(explain(err), true);
        }
        finally {
            b.disabled = false;
        }
    });
    return b;
}
async function refreshAdmin() {
    const s = await admin("status");
    const c = el("containers");
    c.replaceChildren();
    for (const [name, d] of Object.entries(s.containers)) {
        const row = node("div", "", "container-row");
        const main = node("div");
        main.append(node("strong", name), node("p", d.kind + " · " + (d.network ? "外部接続あり" : "隔離")));
        row.append(main, node("span", typeof s.runtime[name] === "string" ? s.runtime[name] : pretty(s.runtime[name] ?? d.running ?? "不明"), "badge"));
        c.append(row);
        row.append(button("定義", () => showDefinition(name), "quiet"));
        if (d.kind === "task" && name !== "root")
            row.append(button("復元履歴", () => showTaskHistory(name), "quiet"));
    }
    el("configuration").replaceChildren(node("pre", pretty({ epoch: s.epoch, privileges: s.privileges, access: s.access, messages: s.messages, scheduler: s.scheduler })));
    const p = el("proposals-list");
    p.replaceChildren();
    let proposals;
    try {
        proposals = await admin("proposals");
    }
    catch (err) {
        p.append(node("p", "提案一覧を取得できない: " + explain(err), "empty"));
        return;
    }
    if (!proposals.length)
        p.append(node("p", "提案はまだない。", "empty"));
    for (const item of proposals) {
        const row = node("div", "", "proposal-row");
        row.append(node("div", item.actor + " · " + localTime(item.created)), node("span", item.status, "badge"), button("詳細", () => showProposal(item.id)));
        p.append(row);
    }
}
async function showDefinition(name) {
    const definition = await admin("definition", { name });
    if (!definition?.manifest)
        throw new Error("定義を取得できない。");
    const detail = el("proposal-detail");
    detail.hidden = false;
    const upload = node("input");
    upload.type = "file";
    upload.multiple = true;
    upload.accept = ".py,.md,.json,.txt";
    const label = node("label", "置換するソースファイルを選択（既存ファイル名のみ）");
    label.append(upload);
    detail.replaceChildren(node("h3", name + " の定義"), node("pre", pretty(definition)), label, button("選択したファイルで変更案を作成", async () => {
        const files = Array.from(upload.files ?? []);
        if (!files.length)
            throw new Error("ファイルを選択する必要がある。");
        const current = await admin("definition", { name });
        if (current.generation !== definition.generation)
            throw new Error("定義が変更された。開き直す必要がある。");
        const manifest = current.manifest;
        for (const file of files) {
            if (file.size > 100_000)
                throw new Error("ファイルが大きすぎる。");
            const content = await file.text();
            if (file.name === name + ".md")
                manifest.security = content;
            else if (Object.hasOwn(manifest.files, file.name))
                manifest.files[file.name] = content;
            else
                throw new Error("定義に存在しないファイル: " + file.name);
        }
        const field = el("proposal-json");
        field.value = pretty({ action: "define", manifest });
        field.scrollIntoView({ block: "center" });
        field.focus({ preventScroll: true });
        notice("変更案を作成した。内容を確認し、提案を登録してレビュー・承認する。");
    }));
    detail.scrollIntoView({ block: "start" });
}
async function showTaskHistory(name) {
    const result = await admin("task_history", { name });
    const detail = el("proposal-detail");
    detail.hidden = false;
    detail.replaceChildren(node("h3", name + " · 構成履歴"), node("p", "復元対象は承認済みのタスク構成であり、私有データは保持される。"));
    if (!result.revisions.length)
        detail.append(node("p", "復元可能な履歴がない。", "empty"));
    for (const revision of result.revisions) {
        const row = node("div", "", "proposal-row");
        row.append(node("span", "epoch " + revision.epoch + " · " + localTime(revision.at)), button("確認", () => showTaskRevision(name, revision.epoch)));
        detail.append(row);
    }
}
async function showTaskRevision(name, revision) {
    const result = await admin("task_revision", { name, revision });
    const detail = el("proposal-detail");
    detail.hidden = false;
    detail.replaceChildren(node("h3", name + " · epoch " + revision + " の復元"), button("履歴に戻る", () => showTaskHistory(name), "quiet"), node("p", "タスクの定義・起動状態・権限・通信許可を復元する。私有データや他のコンテナの定義は変更しない。"), node("h4", "現在のタスク構成"), node("pre", pretty(result.current)), node("h4", "復元するタスク構成"), node("pre", pretty(result.snapshot)));
    detail.append(button("この構成に復元", async () => {
        if (!confirm(name + " を epoch " + revision + " の構成に復元するか。"))
            return;
        await admin("rollback_task", { name, revision, expected_epoch: result.current_epoch });
        await refreshAdmin();
        await showTaskHistory(name);
        notice("タスク構成を復元した。コンテナの再照合を開始した。");
    }, "primary"));
}
async function showProposal(id) {
    const p = await admin("proposal", { id });
    if (!p)
        throw new Error("提案が見つからない。");
    const detail = el("proposal-detail");
    detail.hidden = false;
    detail.replaceChildren(node("h3", "提案 " + id), node("pre", pretty(p.change)), node("p", "状態: " + p.status));
    if (p.review)
        detail.append(node("h4", "AIアドバイザリ"), node("pre", p.review));
    if (p.status === "pending") {
        const row = node("div", "", "action-row");
        row.append(button("レビューを生成", async () => { await admin("review", { id }); await showProposal(id); }));
        if (p.review)
            row.append(button("承認", async () => {
                if (!confirm("表示されている変更とレビューを確認して承認するか。"))
                    return;
                const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(p.review))), b => b.toString(16).padStart(2, "0")).join("");
                await admin("decide", { id, approve: true, review_digest: digest });
                await refreshAdmin();
                await showProposal(id);
            }, "primary"));
        row.append(button("拒否", async () => { if (confirm("提案を拒否するか。")) {
            await admin("decide", { id, approve: false });
            await refreshAdmin();
            await showProposal(id);
        } }));
        detail.append(row);
    }
}
async function refreshProviders(preferred) {
    const [s, credential] = await Promise.all([admin("provider_status"), admin("credential_status")]);
    el("chatgpt-state").textContent = s.chatgpt.connected ? "接続済み" : s.chatgpt.sharing_disabled ? "プラン利用未許可" : "未接続";
    const go = s["opencode-go"];
    el("go-state").textContent = go.reauth_required ? "再ログインが必要" : go.connected ? (go.method === "oauth" ? "OAuth 接続済み" : "APIキー 接続済み") : "未接続";
    el("go-state").title = go.workspace ? "ワークスペース: " + go.workspace : "";
    el("active-model").textContent = s.active ? s.active.provider + " / " + s.active.model : credential.configured ? "APIトークン / " + credential.model : "未選択";
    const chosen = el("provider-select");
    if (preferred)
        chosen.value = preferred;
    else if (!s[chosen.value]?.connected && s.active && s[s.active.provider]?.connected)
        chosen.value = s.active.provider;
    else if (!s[chosen.value]?.connected && go.connected)
        chosen.value = "opencode-go";
    else if (!s[chosen.value]?.connected && s.chatgpt.connected)
        chosen.value = "chatgpt";
    return s;
}
async function refreshProviderModels(preferred) {
    const s = await refreshProviders(preferred);
    const provider = value("provider-select");
    if (s[provider]?.connected)
        await loadProviderModels(s.active?.provider === provider ? s.active.model : undefined);
    else
        clearModels();
}
async function switchView(next) {
    setView(next);
    if (next === "admin")
        await refreshAdmin();
    if (next === "dialogue")
        await loadChatModels();
    if (next === "providers")
        await refreshProviderModels();
}
for (const n of document.querySelectorAll("[data-view]"))
    n.addEventListener("click", () => { notice(""); void switchView(n.dataset.view).catch(e => notice(explain(e), true)); });
action("retry", refreshSession);
action("login-form", async () => {
    try {
        await passkey(initialized ? "login" : "register", { password: value("initial-password").trim() });
    }
    finally {
        el("initial-password").value = "";
    }
    await refreshSession();
}, true);
action("sudo", async () => { await passkey("sudo"); el("account-menu").open = false; await refreshSession(); notice("管理権限は10分間有効である。"); });
action("add-passkey", async () => { if (!sudo) {
    await passkey("sudo");
    await refreshSession();
} await passkey("register"); notice("パスキーを追加した。"); });
action("logout", async () => { await auth("logout"); pendingCallback = ""; el("callback-url").value = ""; await refreshSession(); });
action("refresh-all-events", refreshEvents);
const providerNames = { chatgpt: "ChatGPT", "opencode-go": "OpenCode Go", compatible: "APIトークン" };
async function loadChatModels() {
    const generation = ++chatCatalogGeneration;
    const select = el("chat-model");
    const data = await request("/api/chat", { op: "models" });
    if (!authenticated || generation !== chatCatalogGeneration)
        return;
    const previous = select.value, active = data.default;
    select.replaceChildren(new Option(active ? "既定: " + active.model : "既定のモデル", ""));
    for (const m of data.models) {
        select.append(new Option((providerNames[m.provider] ?? m.provider) + " / " + m.name, JSON.stringify({ provider: m.provider, model: m.model })));
    }
    if (Array.from(select.options).some(o => o.value === previous))
        select.value = previous;
    const failed = Object.entries(data.errors ?? {});
    if (failed.length && view === "dialogue") {
        notice(failed.map(([p, error]) => (providerNames[p] ?? p) + ": " + providerError(error)).join(" / "), true);
    }
}
action("load-chat-models", loadChatModels);
action("chat-form", async () => {
    const input = el("chat-input"), content = input.value.trim();
    if (!content)
        return;
    const selected = value("chat-model");
    const selection = selected ? JSON.parse(selected) : null;
    input.value = "";
    pushMessage("user", content);
    try {
        let answer;
        try {
            answer = await request("/api/chat", { text: content, history: conversation ? [] : historyMessages, conversation, selection });
        }
        catch (err) {
            if (!(err instanceof Error) || err.message !== "conversation_unavailable" || !conversation)
                throw err;
            conversation = null;
            answer = await request("/api/chat", { text: content, history: historyMessages, selection });
        }
        if (!authenticated)
            return;
        conversation = typeof answer === "object" && typeof answer.conversation === "string" ? answer.conversation : null;
        if (!selection && answer.model) {
            el("chat-model").options[0].text = "既定: " + answer.model.model;
        }
        const responseText = typeof answer === "string" ? answer : answer.text;
        const proposalId = typeof answer === "object" && typeof answer.proposal_id === "string" ? answer.proposal_id : null;
        const recorded = proposalId ? responseText + "\n\n構成変更の提案: " + proposalId + "（承認待ち）" : responseText;
        pushMessage("assistant", recorded);
        if (proposalId) {
            const row = el("messages").lastElementChild;
            row?.append(button("提案を確認", async () => { await switchView("admin"); await showProposal(proposalId); }));
        }
        historyMessages.push({ role: "user", content }, { role: "assistant", content: recorded });
    }
    catch (err) {
        pushMessage("error", explain(err));
    }
}, true);
action("refresh-admin", refreshAdmin);
action("proposal-form", async () => { const id = await admin("propose", { change: JSON.parse(value("proposal-json")) }); await refreshAdmin(); await showProposal(id); }, true);
action("show-audit", async () => { const a = el("audit-log"); a.hidden = false; a.textContent = pretty(await admin("audit")); });
action("refresh-providers", () => refreshProviderModels());
action("oauth-start", async () => {
    const { url } = await admin("oauth_begin");
    el("callback-url").value = "";
    pendingCallback = "";
    const u = new URL(url);
    if (u.protocol !== "https:" || u.hostname !== "auth.openai.com")
        throw new Error("認証URLが不正である。");
    const link = el("oauth-link");
    link.href = url;
    link.hidden = false;
    notice("認証ページを開く。ブラウザが127.0.0.1に接続できない場合は、アドレス欄の完全なURLをコピーして貼り付ける。");
});
async function finishCallback() {
    const input = el("callback-url");
    const callback = input.value.trim();
    try {
        await admin("oauth_finish", { callback });
    }
    catch (error) {
        // A consumed code cannot be retried. Keep the input only for correctable callback errors or sudo.
        const code = error instanceof Error ? error.message : "";
        if (!["sudo_required", "chatgpt_invalid_callback", "chatgpt_invalid_state", "chatgpt_missing_code", "chatgpt_missing_client"].includes(code)) {
            input.value = "";
            pendingCallback = "";
            el("oauth-link").hidden = true;
        }
        await refreshProviders().catch(() => { });
        throw error;
    }
    input.value = "";
    pendingCallback = "";
    el("oauth-link").hidden = true;
    notice("ChatGPTの認証を登録した。");
    await refreshProviderModels("chatgpt").catch(err => notice("認証登録済み。モデル一覧の取得に失敗した: " + explain(err), true));
}
action("callback-form", finishCallback, true);
function closeGoPanel() {
    window.clearTimeout(goTimer);
    goAttempt = null;
    el("go-auth-panel").hidden = true;
    el("go-code").value = "";
    el("go-oauth-link").removeAttribute("href");
}
function scheduleGoPoll(id, seconds) {
    window.clearTimeout(goTimer);
    goTimer = window.setTimeout(() => void pollGo(id), Math.max(1, seconds) * 1000);
}
async function pollGo(id) {
    if (!authenticated || goAttempt !== id)
        return;
    try {
        const result = await admin("go_oauth_poll", { id });
        if (goAttempt !== id)
            return;
        if (result.state === "pending") {
            el("go-auth-status").textContent = "ブラウザでの承認とワークスペース選択を待機中";
            scheduleGoPoll(id, result.retry_after);
        }
        else if (result.state === "connected") {
            closeGoPanel();
            clearModels();
            notice("OpenCode GoのOAuth認証を登録した。利用するモデルを選択できる。");
            await refreshProviderModels("opencode-go").catch(err => notice(explain(err), true));
        }
        else {
            throw new Error("go_authorization_failed");
        }
    }
    catch (err) {
        if (goAttempt !== id)
            return;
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
    if (url.origin !== "https://opencode.ai" || url.pathname.replace(/\/$/, "") !== "/console/device")
        throw new Error("go_invalid_authorization");
    goAttempt = a.id;
    el("go-code").value = a.user_code;
    el("go-oauth-link").href = url.href;
    el("go-auth-panel").hidden = false;
    el("go-auth-status").textContent = "確認コードをブラウザで照合し、Go契約のワークスペースを選択する。";
    scheduleGoPoll(a.id, a.retry_after);
});
action("go-oauth-cancel", async () => {
    const id = goAttempt;
    if (!id)
        return;
    window.clearTimeout(goTimer);
    const result = await admin("go_oauth_cancel", { id });
    closeGoPanel();
    await refreshProviders();
    notice(result.cancelled ? "認証を中止した。" : "認証処理は終了している。");
});
action("go-form", async () => {
    const key = el("go-key");
    try {
        await admin("go_connect", { key: key.value });
    }
    finally {
        key.value = "";
    }
    closeGoPanel();
    clearModels();
    notice("OpenCode GoのAPIキーを登録した。");
    await refreshProviderModels("opencode-go");
}, true);
for (const b of document.querySelectorAll("[data-disconnect]"))
    b.addEventListener("click", async () => {
        if (!confirm("登録された認証情報を削除するか。"))
            return;
        b.disabled = true;
        try {
            const result = await admin("provider_disconnect", { provider: b.dataset.disconnect });
            if (b.dataset.disconnect === "opencode-go")
                closeGoPanel();
            clearModels();
            await refreshProviderModels();
            notice(b.dataset.disconnect === "opencode-go" && !result.remote_revoked ? "Curatorium側の接続を解除した。必要ならConsoleでも認証を取り消す。" : "接続を解除した。");
        }
        catch (err) {
            notice(explain(err), true);
        }
        finally {
            b.disabled = false;
        }
    });
function clearModels() {
    providerCatalogGeneration++;
    el("model-select").replaceChildren(new Option("モデルを取得する", ""));
}
async function loadProviderModels(defaultModel) {
    const provider = value("provider-select");
    const select = el("model-select");
    const previous = defaultModel ?? select.value;
    clearModels();
    const generation = providerCatalogGeneration;
    select.replaceChildren(new Option("取得中…", ""));
    const current = () => authenticated && generation === providerCatalogGeneration && provider === value("provider-select");
    let rows;
    try {
        rows = await admin("provider_models", { provider });
    }
    catch (err) {
        if (!current())
            return;
        select.replaceChildren(new Option("取得失敗", ""));
        throw err;
    }
    if (!current())
        return;
    if (!rows.length) {
        select.replaceChildren(new Option("利用可能なモデルがない", ""));
        return;
    }
    select.replaceChildren(new Option("モデルを選択", ""));
    for (const m of rows)
        select.append(new Option(m.name + " (" + m.id + ")", m.id));
    if (Array.from(select.options).some(o => o.value === previous))
        select.value = previous;
}
el("provider-select").addEventListener("change", () => {
    notice("");
    void loadProviderModels("").catch(err => notice(explain(err), true));
});
action("load-models", () => loadProviderModels());
action("model-form", async () => { await admin("provider_select", { provider: value("provider-select"), model: value("model-select") }); await refreshProviders(); notice("利用モデルを設定した。"); }, true);
action("api-form", async () => { const token = el("api-token"); try {
    await admin("credential_set", { endpoint: value("api-endpoint"), model: value("api-model"), token: token.value });
}
finally {
    token.value = "";
} await refreshProviders(); notice("APIトークンを登録した。"); }, true);
void refreshSession();
setInterval(() => { if (authenticated)
    void refreshSession(); }, 30000);

// Open-ended RPC payloads use Reply. Common chat/auth/event records
// have explicit frontend contracts.
export type Reply = Record<string, any>;
export type Session = {
  initialized: boolean;
  authenticated: boolean;
  sudo: boolean;
};
export type ConversationSummary = { id: number; title: string; parent?: number | null; project?: string | null; state?: string };
export type Project = {name: string; title: string};
export type AgentQuestion = {id: string; text: string; options: string[]};
export type ModelSelection = { provider: string; model: string };
export type Usage = { input_tokens: number; cached_tokens?: number };
export type MessageRecord = {
  role: string;
  content: string;
  id?: number;
  sender?: number | null;
  proposal_ids?: string[];
  detail?: string;
};
export type ConversationHistory = {
  messages: MessageRecord[];
  active?: string | null;
  partial?: string;
  provisioning?: boolean;
  state?: string;
  question?: AgentQuestion | null;
  activity?: string;
  usage?: Usage | null;
  selection?: ModelSelection | null;
  effort?: string | null;
};
export type ModelCatalog = {
  default?: ModelSelection | null;
  models: (ModelSelection & { name: string })[];
  errors?: Record<string, Reply | string>;
};
export type ExecutionEvent = {
  id: number;
  at: number;
  actor: string;
  actor_title?: string | null;
  kind: string;
  title?: string;
  state: string;
  parent: number | null;
  related?: string | null;
  metadata?: Record<string, unknown> | null;
};

const errorLabels: Record<string, string> = {
  generation_cancelled: "応答を中断した。",
  generation_not_active: "応答生成は終了している。",
  history_storage_failed: "対話履歴の読み書きに失敗した。",
  workspace_operation_failed: "共有ファイルを読み書きできない。",
  invalid_effort: "指定したeffortは利用できない。",
  direct_change_denied_or_stale: "直接変更の権限がないか、構成が変更された。",
  session_required: "パスキーでログインする必要がある。",
  auth_service_failed: "認証サービスへの接続または認証状態の確認に失敗した。",
  service_denied: "サービス接続が拒否された。起動設定と接続権限を確認する。",
  sudo_required: "パスキーで管理権限を有効化する必要がある。",
  invalid_review_target: "レビュー対象の候補を確認してください。",
  invalid_review_text: "レビュー本文を入力してください。NUL 文字は使えません。",
  review_text_too_large: "レビュー本文は UTF-8 で 64 KiB 以下にしてください。",
  not_pending: "この提案は審査待ちではありません。",
  stale_proposal: "構成が変更されました。提案を更新し、候補を確認してください。",
  stale_rollback_preview:
    "構成が変更されたため、履歴を開き直して復元内容を確認する必要がある。",
  revision_not_found: "指定されたタスクの履歴が見つからない。",
  invalid_task_revision: "このタスクは復元対象にできない。",
  denied_or_not_task: "タスク履歴を参照する権限がないか、対象外である。",
  events_denied: "対話タスクに実行イベントの取得権限がない。",
  container_unavailable: "対象コンテナに接続できない。",
  container_send_failed: "コンテナへの要求送信に失敗した。",
  container_response_timeout: "コンテナからの応答が時間内に得られなかった。",
  container_response_closed: "コンテナが応答を返す前に接続を切断した。",
  container_response_invalid:
    "コンテナから受信した応答がJSONオブジェクトではない。",
  container_response_failed: "コンテナから応答を受信できなかった。",
  initialization_denied:
    "初期化パスワードが一致しない。稼働中のauthサービスからCLIで再取得して入力する。",
  authentication_failed: "パスキーの検証に失敗した。",
  invalid_tool_call: "ツール要求の形式が不正である。実行せずに終了した。",
  unexpected_tool_call: "ツールを指定していない推論でツール要求が返された。",
  invalid_tools: "ツール定義が不正である。",
  agent_creating: "実行環境を生成中である。",
  agent_operation_failed: "エージェントの操作に失敗した。",
  generation_interrupted: "サービスの再起動により実行が中断された。",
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
  chatgpt_invalid_callback:
    "認証後のコールバックURL全体を貼り付ける必要がある。",
  chatgpt_invalid_state:
    "開始した認証とコールバックが一致しない。認証を開始し直す。",
  chatgpt_authorization_expired:
    "認証の期限が切れたか、認証を開始したセッションと一致しない。開始し直す。",
  chatgpt_authorization_denied: "OpenAIで認証が拒否された。",
  chatgpt_missing_code: "コールバックURLに認証コードがない。",
  chatgpt_missing_client: "コールバックURLに発行されたクライアントIDがない。",
  chatgpt_client_mismatch: "登録済みのクライアントIDと認証応答が一致しない。",
  chatgpt_token_unreachable:
    "LLMサービスからOpenAIのトークンエンドポイントに接続できない。",
  chatgpt_token_exchange_failed:
    "OpenAIが認証コードまたはトークンの交換を拒否した。",
  chatgpt_invalid_token_response: "OpenAIのトークン応答が不正である。",
  chatgpt_signing_keys_failed: "OpenAIの署名検証鍵を取得できなかった。",
  chatgpt_storage_failed: "LLMサービスの認証情報を読み書きできなかった。",
  chatgpt_identity_verification_failed:
    "OpenAIのIDトークンを検証できなかった。",
  chatgpt_account_mismatch: "登録済みのChatGPTアカウントと一致しない。",
  plan_permission_required:
    "ChatGPTプランを利用する権限が許可されていない。もう一度認証して許可する。",
  invalid_tokens: "必要なアクセストークンまたはリフレッシュトークンがない。",
  invalid_token_type: "OpenAIのトークン種別が不正である。",
  invalid_expiry: "OpenAIのトークン有効期限が不正である。",
  chatgpt_not_connected: "ChatGPTにログインする必要がある。",
  chatgpt_no_models:
    "ChatGPTの認証は登録されているが、このアカウントから表示可能なモデルが返されなかった。",
  catalog_unavailable: "モデル一覧の取得処理に失敗した。",
  go_client_registration_failed:
    "OpenCode ConsoleにCuratoriumを登録できなかった。",
  go_auth_start_failed: "OpenCode Goの認証を開始できなかった。",
  go_authorization_in_progress: "別のセッションでGoの認証が進行中である。",
  go_authorization_expired:
    "OpenCode Goの確認コードが期限切れである。ログインを開始し直す。",
  go_authorization_denied: "OpenCode Goの認証が拒否された。",
  go_authorization_failed: "OpenCode Goの認証を完了できなかった。",
  go_invalid_authorization: "OpenCode Consoleの認証応答が不正である。",
  go_workspace_required:
    "Go契約があるワークスペースを認証時に選択する必要がある。",
  go_workspace_changed:
    "認証されたワークスペースが変更された。再ログインが必要である。",
  go_subscription_required: "選択したワークスペースのGoモデルを利用できない。",
  go_catalog_failed: "Goの利用可能モデルを確認できなかった。",
  go_invalid_token: "OpenCode Goの認証情報を検証できなかった。",
  go_not_connected: "OpenCode Goにログインする必要がある。",
  go_reauthentication_required: "OpenCode Goの再ログインが必要である。",
  go_refresh_failed: "OpenCode Goの認証情報を更新できなかった。",
  go_invalid_key: "Go APIキーが不正である。",
  credential_not_configured: "LLM接続画面でモデルを設定する必要がある。",
  approval_requires_current_review_authorization:
    "現在の構成に対するレビューと、構成変更の権限が必要である。",
};
export function explain(err: unknown) {
  const s = err instanceof Error ? err.message : String(err);
  return (
    (errorLabels[s] ?? s) +
    (err instanceof Error && typeof (err as any).detail === "string"
      ? "：" + (err as any).detail
      : "")
  );
}
export function providerError(result: Reply | string) {
  const code = typeof result === "string" ? result : result.error;
  const status = typeof result === "string" ? null : result.status;
  const detail = typeof result === "string" ? null : result.provider_error;
  return (
    (errorLabels[code] ?? code) +
    (Number.isInteger(status)
      ? " (HTTP " + status + (detail ? ", " + detail : "") + ")"
      : "")
  );
}
function failure(result: Reply | null): Error {
  const code = result?.error ?? "request_failed";
  if (result && Number.isInteger(result.status))
    return new Error(providerError(result));
  if (typeof code === "object")
    return Object.assign(new Error(JSON.stringify(code)), { detail: code });
  return Object.assign(new Error(code), { detail: result?.detail });
}
async function readJson(r: Response): Promise<Reply> {
  const raw = await r.text();
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("HTTP " + r.status + "：" + raw);
  }
}
async function checked(r: Response): Promise<Reply> {
  const result = await readJson(r);
  if (!r.ok || result?.error) throw failure(result);
  return result;
}
export async function request<T = any>(path: string, body?: Reply): Promise<T> {
  const r = await fetch(
    path,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  return (await checked(r)).ok;
}
export const auth = (op: string, fields: Reply = {}) =>
  request("/api/auth", { op, ...fields });
export const admin = (op: string, fields: Reply = {}) =>
  request("/api/admin", { op, ...fields });
function decode(s: string): ArrayBuffer {
  const binary = atob(
    s
      .replace(/-/g, "+")
      .replace(/_/g, "/")
      .padEnd(Math.ceil(s.length / 4) * 4, "="),
  );
  const data = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) data[i] = binary.charCodeAt(i);
  return data.buffer;
}
function base64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (n) => String.fromCharCode(n)).join(""));
}
function encode(ab: ArrayBuffer): string {
  return base64(new Uint8Array(ab))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}
export async function passkey(
  purpose: "register" | "login" | "sudo",
  fields: Reply = {},
) {
  if (!window.PublicKeyCredential || !navigator.credentials)
    throw new Error("このブラウザまたは接続ではパスキーを利用できない。");
  const { id, options } = await auth(purpose + "_begin", fields);
  const publicKey = { ...options, challenge: decode(options.challenge) };
  for (const key of ["allowCredentials", "excludeCredentials"]) {
    if (options[key])
      publicKey[key] = options[key].map((x: Reply) => ({
        ...x,
        id: decode(x.id),
      }));
  }
  let credential: PublicKeyCredential | null;
  let response: Reply;
  if (purpose === "register") {
    publicKey.user = { ...options.user, id: decode(options.user.id) };
    credential = (await navigator.credentials.create({
      publicKey,
    })) as PublicKeyCredential | null;
    if (!credential) throw new Error("パスキーの登録が中断された。");
    const r = credential.response as AuthenticatorAttestationResponse;
    response = {
      clientDataJSON: encode(r.clientDataJSON),
      attestationObject: encode(r.attestationObject),
    };
  } else {
    credential = (await navigator.credentials.get({
      publicKey,
    })) as PublicKeyCredential | null;
    if (!credential) throw new Error("パスキー認証が中断された。");
    const r = credential.response as AuthenticatorAssertionResponse;
    response = {
      clientDataJSON: encode(r.clientDataJSON),
      authenticatorData: encode(r.authenticatorData),
      signature: encode(r.signature),
      userHandle: r.userHandle ? encode(r.userHandle) : null,
    };
  }
  await auth(purpose + "_finish", {
    id,
    credential: {
      id: credential.id,
      rawId: encode(credential.rawId),
      type: credential.type,
      response,
      clientExtensionResults: credential.getClientExtensionResults(),
    },
  });
}
export function uploadFile(
  file: File,
  path: string,
  report: (message: string) => void,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const abort = () => {
      xhr.abort();
      finish(new Error("アップロードを中止した。"));
    };
    const finish = (err?: Error) => {
      signal.removeEventListener("abort", abort);
      err ? reject(err) : resolve();
    };
    if (signal.aborted) {
      finish(new Error("アップロードを中止した。"));
      return;
    }
    signal.addEventListener("abort", abort, { once: true });
    xhr.open("PUT", workspaceUrl("file", path));
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (e) =>
      report(
        e.lengthComputable
          ? "転送中 " + Math.floor((100 * e.loaded) / e.total) + "%"
          : "転送中",
      );
    xhr.upload.onload = () => report("保存結果を待機中");
    xhr.onerror = () => finish(new Error("通信に失敗した。"));
    xhr.onabort = () => finish(new Error("アップロードを中止した。"));
    xhr.onload = () => {
      try {
        const response = JSON.parse(xhr.responseText);
        if (xhr.status < 200 || xhr.status >= 300 || response.error)
          throw failure(response);
        if (response.ok !== true) throw new Error("container_response_invalid");
        finish();
      } catch (err) {
        finish(
          err instanceof SyntaxError
            ? new Error("HTTP " + xhr.status + "：不正な応答")
            : (err as Error),
        );
      }
    };
    try {
      xhr.send(file);
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export const chat = <T = any>(op: string, fields: Reply = {}) =>
  request<T>("/api/chat", { op, ...fields });
const sharedPath = (path: string) =>
  path.replace(/^\/shared\/?/, "").replace(/^\/+/, "");
const workspaceUrl = (endpoint: string, path: string) =>
  "/api/workspace/" +
  endpoint +
  "?path=" +
  encodeURIComponent(sharedPath(path));
async function workspaceJson<T>(url: string, init?: RequestInit): Promise<T> {
  return (await checked(await fetch(url, init))).ok as T;
}
async function workspaceConfirmed(url: string, init?: RequestInit) {
  if ((await workspaceJson<unknown>(url, init)) !== true)
    throw new Error("container_response_invalid");
}
export async function listShared(path: string) {
  return await workspaceJson<
    { name: string; directory: boolean; size?: number; modified?: number }[]
  >(workspaceUrl("list", path));
}
export async function statShared(path: string) {
  return await workspaceJson<{
    directory: boolean;
    size?: number;
    modified?: number;
  }>(workspaceUrl("stat", path));
}
export async function readShared(path: string) {
  const r = await fetch(workspaceUrl("file", path));
  if (!r.ok) throw failure(await readJson(r));
  return new Uint8Array(await r.arrayBuffer());
}
export async function writeShared(path: string, bytes: Uint8Array) {
  await workspaceConfirmed(workspaceUrl("file", path), {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(bytes),
  });
}
export async function deleteShared(path: string) {
  await workspaceConfirmed("/api/workspace/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: sharedPath(path) }),
  });
}
export async function copyShared(path: string, to: string) {
  await workspaceConfirmed("/api/workspace/copy", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: sharedPath(path), to: sharedPath(to) }),
  });
}
export async function moveShared(path: string, to: string) {
  await workspaceConfirmed("/api/workspace/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path: sharedPath(path), to: sharedPath(to) }),
  });
}
export const zipSharedUrl = (path: string) => workspaceUrl("zip", path);
export const localTime = (t: number) => new Date(t * 1000).toLocaleString();

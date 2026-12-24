import { useEffect, useState, useRef } from "react";
import { ExternalLink } from "lucide-react";
import { admin, explain, type Reply } from "./api";
import {
  Action,
  Field,
  Notice,
  Panel,
  Refresh,
  Select,
  Status,
  Tabs,
  TextInput,
  useUI,
} from "./ui";
const tabs: [string, string][] = [
  ["chatgpt", "ChatGPT"],
  ["go", "OpenCode Go"],
  ["compatible", "APIトークン"],
  ["models", "利用モデル"],
];
export default function Providers({
  active,
  oauthCallback,
  clearCallback,
}: {
  active: boolean;
  oauthCallback: string;
  clearCallback: () => void;
}) {
  const { notify, sudo, elevate } = useUI();
  const [tab, setTab] = useState("chatgpt"),
    [state, setState] = useState<Reply>({}),
    [credential, setCredential] = useState<Reply>({}),
    [oauth, setOAuth] = useState(""),
    [callback, setCallback] = useState(""),
    [go, setGo] = useState<Reply | null>(null),
    [key, setKey] = useState(""),
    [endpoint, setEndpoint] = useState(""),
    [apiModel, setAPIModel] = useState(""),
    [token, setToken] = useState(""),
    [provider, setProvider] = useState("chatgpt"),
    [model, setModel] = useState(""),
    [models, setModels] = useState<Reply[]>([]),
    [auxProvider, setAuxProvider] = useState("chatgpt"),
    [auxModel, setAuxModel] = useState(""),
    [auxModels, setAuxModels] = useState<Reply[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null),
    attempt = useRef(""),
    alive = useRef(true),
    catalog = useRef(0),
    auxCatalog = useRef(0);
  const refresh = async () => {
    const [s, c] = await Promise.all([
      admin("provider_status"),
      admin("credential_status"),
    ]);
    if (!alive.current) return;
    setState(s);
    setCredential(c);
    setEndpoint(c.endpoint ?? "");
    setAPIModel(c.model ?? "");
    return s;
  };
  const load = async (p = provider, selected = model) => {
    const seq = ++catalog.current;
    setModels([]);
    const rows = await admin("provider_models", { provider: p });
    if (seq === catalog.current && alive.current) {
      setModels(rows);
      setModel(rows.some((m: Reply) => m.id === selected) ? selected : "");
    }
  };
  const loadAuxiliary = async (p = auxProvider, selected = auxModel) => {
    const seq = ++auxCatalog.current;
    setAuxModels([]);
    const rows = await admin("provider_models", { provider: p });
    if (seq === auxCatalog.current && alive.current) {
      setAuxModels(rows);
      setAuxModel(rows.some((m: Reply) => m.id === selected) ? selected : "");
    }
  };
  const stop = () => {
    attempt.current = "";
    if (timer.current) clearTimeout(timer.current);
    setGo(null);
  };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      attempt.current = "";
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  useEffect(() => {
    if (active)
      void refresh()
        .then((s) => {
          if (s?.active) {
            setProvider(s.active.provider);
            setModel(s.active.model);
          }
          if (s?.auxiliary) {
            setAuxProvider(s.auxiliary.provider);
            setAuxModel(s.auxiliary.model);
          }
        })
        .catch((e) => notify(explain(e), true));
  }, [active, sudo]);
  const finish = async (value: string) => {
    try {
      await admin("oauth_finish", { callback: value.trim() });
      setCallback("");
      setOAuth("");
      clearCallback();
      await refresh();
      setProvider("chatgpt");
      setTab("models");
      await load("chatgpt", "");
      await loadAuxiliary("chatgpt", "");
      notify("ChatGPTの認証を登録した。");
    } catch (e) {
      const code = e instanceof Error ? e.message : "";
      if (
        ![
          "sudo_required",
          "chatgpt_invalid_callback",
          "chatgpt_invalid_state",
          "chatgpt_missing_code",
          "chatgpt_missing_client",
        ].includes(code)
      ) {
        setCallback("");
        setOAuth("");
        clearCallback();
      }
      throw e;
    }
  };
  const handled = useRef("");
  useEffect(() => {
    if (!oauthCallback) return;
    setTab("chatgpt");
    setCallback(oauthCallback);
    if (sudo && handled.current !== oauthCallback) {
      handled.current = oauthCallback;
      void finish(oauthCallback).catch((e) => notify(explain(e), true));
    }
  }, [oauthCallback, sudo]);
  const poll = async (id: string, seconds: number) => {
    timer.current = setTimeout(
      async () => {
        if (attempt.current !== id) return;
        try {
          const r = await admin("go_oauth_poll", { id });
          if (attempt.current !== id) return;
          if (r.state === "pending") void poll(id, r.retry_after);
          else if (r.state === "connected") {
            stop();
            await refresh();
            setProvider("opencode-go");
            setTab("models");
            await load("opencode-go", "");
            await loadAuxiliary("opencode-go", "");
            notify("OpenCode Goの認証を登録した。");
          } else throw new Error("go_authorization_failed");
        } catch (e) {
          stop();
          notify(explain(e), true);
        }
      },
      Math.max(1, seconds) * 1000,
    );
  };
  const disconnect = async (p: string) => {
    if (confirm("登録された認証情報を削除するか。")) {
      await admin("provider_disconnect", { provider: p });
      if (p === "opencode-go") stop();
      await refresh();
      notify("接続を解除した。");
    }
  };
  const connected = (p: string) => state[p]?.connected;
  return (
    <div className="page-content">
      {!sudo && (
        <Notice>
          LLM接続の変更には管理権限が必要である。{" "}
          <Action run={elevate}>管理権限を有効化</Action>
        </Notice>
      )}
      <Tabs
        items={tabs}
        active={tab}
        select={(v) => {
          setTab(v);
          if (v === "models") {
            void load().catch((e) => notify(explain(e), true));
            void loadAuxiliary().catch((e) => notify(explain(e), true));
          }
        }}
      />
      {tab === "chatgpt" && (
        <Panel
          title="ChatGPT / Codex"
          actions={
            <>
              <Status tone={connected("chatgpt") ? "teal" : "gray"}>
                {connected("chatgpt")
                  ? "接続済み"
                  : state.chatgpt?.sharing_disabled
                    ? "プラン利用未許可"
                    : "未接続"}
              </Status>
              <Refresh run={refresh} />
            </>
          }
        >
          <div className="form">
            <p>
              ChatGPTアカウントで認証し、契約プランのモデルをCuratoriumから利用できるようにする。
            </p>
            <Action
              colorPalette="blue"
              variant="solid"
              run={async () => {
                const { url } = await admin("oauth_begin");
                const u = new URL(url);
                if (u.origin !== "https://auth.openai.com")
                  throw new Error("認証URLが不正である。");
                setOAuth(u.href);
                setCallback("");
              }}
            >
              Continue with ChatGPT
            </Action>
            {oauth && (
              <a
                href={oauth}
                target="_blank"
                rel="noopener noreferrer"
                className="download-link"
              >
                認証ページを開く
                <ExternalLink size={15} />
              </a>
            )}
            <p>
              認証後に接続できない場合は、ブラウザのアドレス欄をコピーして貼り付ける。
            </p>
            <Field label="認証後のアドレス">
              <TextInput
                value={callback}
                onChange={(e) => setCallback(e.target.value)}
                autoComplete="off"
                spellCheck={false}
              />
            </Field>
            <Action disabled={!callback.trim()} run={() => finish(callback)}>
              認証を完了
            </Action>
            {connected("chatgpt") && (
              <Action colorPalette="red" run={() => disconnect("chatgpt")}>
                接続を解除
              </Action>
            )}
          </div>
        </Panel>
      )}
      {tab === "go" && (
        <Panel
          title="OpenCode Go"
          actions={
            <Status tone={connected("opencode-go") ? "teal" : "gray"}>
              {state["opencode-go"]?.reauth_required
                ? "再ログインが必要"
                : connected("opencode-go")
                  ? "接続済み"
                  : "未接続"}
            </Status>
          }
        >
          <div className="form">
            <p>ブラウザで認証し、Goの契約があるワークスペースを選択する。</p>
            <Action
              variant="solid"
              colorPalette="blue"
              run={async () => {
                const a = await admin("go_oauth_begin");
                const u = new URL(a.url);
                if (
                  u.origin !== "https://opencode.ai" ||
                  u.pathname.replace(/\/$/, "") !== "/console/device"
                )
                  throw new Error("go_invalid_authorization");
                stop();
                attempt.current = a.id;
                setGo(a);
                void poll(a.id, a.retry_after);
              }}
            >
              OpenCode Goでログイン
            </Action>
            {go && (
              <Notice>
                <div className="form">
                  <Field label="確認コード">
                    <TextInput readOnly value={go.user_code} />
                  </Field>
                  <a href={go.url} target="_blank" rel="noopener noreferrer">
                    認証ページを開く
                  </a>
                  <p>ブラウザでの承認とワークスペース選択を待機中</p>
                  <Action
                    run={async () => {
                      await admin("go_oauth_cancel", { id: go.id });
                      stop();
                    }}
                  >
                    中止
                  </Action>
                </div>
              </Notice>
            )}
            <details>
              <summary>APIキーで接続する</summary>
              <Field label="APIキー">
                <TextInput
                  type="password"
                  value={key}
                  onChange={(e) => setKey(e.target.value)}
                />
              </Field>
              <Action
                disabled={!key}
                run={async () => {
                  try {
                    await admin("go_connect", { key });
                    stop();
                    await refresh();
                  } finally {
                    setKey("");
                  }
                }}
              >
                登録
              </Action>
            </details>
            {connected("opencode-go") && (
              <Action colorPalette="red" run={() => disconnect("opencode-go")}>
                接続を解除
              </Action>
            )}
          </div>
        </Panel>
      )}
      {tab === "compatible" && (
        <Panel
          title="OpenAI互換API"
          actions={
            <Status tone={credential.configured ? "teal" : "gray"}>
              {credential.configured ? "設定済み" : "未設定"}
            </Status>
          }
        >
          <div className="form">
            <Field label="エンドポイント">
              <TextInput
                value={endpoint}
                onChange={(e) => setEndpoint(e.target.value)}
              />
            </Field>
            <Field label="モデル">
              <TextInput
                value={apiModel}
                onChange={(e) => setAPIModel(e.target.value)}
              />
            </Field>
            <Field label="APIトークン">
              <TextInput
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                autoComplete="new-password"
              />
            </Field>
            <Action
              variant="solid"
              colorPalette="blue"
              run={async () => {
                try {
                  await admin("credential_set", {
                    endpoint,
                    model: apiModel,
                    token,
                  });
                  await refresh();
                } finally {
                  setToken("");
                }
              }}
            >
              保存
            </Action>
            {credential.configured && (
              <>
                <Action
                  run={async () => {
                    await admin("credential_check");
                    notify("接続を確認した。");
                  }}
                >
                  接続を確認
                </Action>
                <Action
                  colorPalette="red"
                  run={async () => {
                    if (confirm("認証情報を削除するか。")) {
                      await admin("credential_delete");
                      await refresh();
                    }
                  }}
                >
                  削除
                </Action>
              </>
            )}
          </div>
        </Panel>
      )}
      {tab === "models" && (
        <Panel title="利用モデル" actions={<Refresh run={() => load()} />}>
          <div className="form">
            <p>
              現在:{" "}
              {state.active
                ? state.active.provider + " / " + state.active.model
                : "未選択"}
            </p>
            <Field label="プロバイダー">
              <Select
                value={provider}
                onChange={(p) => {
                  setProvider(p);
                  setModel("");
                  void load(p, "").catch((e) => notify(explain(e), true));
                }}
                options={[
                  { value: "chatgpt", label: "ChatGPT" },
                  { value: "opencode-go", label: "OpenCode Go" },
                  { value: "compatible", label: "APIトークン" },
                ]}
              />
            </Field>
            <Field label="モデル">
              <Select
                value={model}
                onChange={setModel}
                options={[
                  { value: "", label: "モデルを選択" },
                  ...models.map((m) => ({
                    value: m.id,
                    label: m.name + " (" + m.id + ")",
                  })),
                ]}
              />
            </Field>
            <Action
              disabled={!model}
              variant="solid"
              colorPalette="blue"
              run={async () => {
                await admin("provider_select", { provider, model });
                await refresh();
                notify("利用モデルを設定した。");
              }}
            >
              利用モデルを設定
            </Action>
            <p>
              タイトル生成:{" "}
              {state.auxiliary
                ? state.auxiliary.provider + " / " + state.auxiliary.model
                : "既定モデル"}
            </p>
            <Field label="タイトル生成プロバイダー">
              <Select
                value={auxProvider}
                onChange={(p) => {
                  setAuxProvider(p);
                  setAuxModel("");
                  void loadAuxiliary(p, "").catch((e) => notify(explain(e), true));
                }}
                options={[
                  { value: "chatgpt", label: "ChatGPT" },
                  { value: "opencode-go", label: "OpenCode Go" },
                  { value: "compatible", label: "APIトークン" },
                ]}
              />
            </Field>
            <Field label="タイトル生成モデル">
              <Select
                value={auxModel}
                onChange={setAuxModel}
                options={[
                  { value: "", label: "モデルを選択" },
                  ...auxModels.map((m) => ({
                    value: m.id,
                    label: m.name + " (" + m.id + ")",
                  })),
                ]}
              />
            </Field>
            <Action
              disabled={!auxModel}
              variant="solid"
              colorPalette="blue"
              run={async () => {
                await admin("auxiliary_select", { provider: auxProvider, model: auxModel });
                await refresh();
                notify("タイトル生成モデルを設定した。");
              }}
            >
              タイトル生成モデルを設定
            </Action>
          </div>
        </Panel>
      )}
    </div>
  );
}

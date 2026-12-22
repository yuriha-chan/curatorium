import { createRoot } from "react-dom/client";
import {
  Component,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import {
  MessagesSquare,
  Activity,
  Settings,
  Folder,
  Plug,
  Menu,
  Plus,
  KeyRound,
  LogOut,
  ShieldCheck,
  X,
} from "lucide-react";
import {
  auth,
  chat,
  explain,
  passkey,
  request,
  type Reply,
  type Session,
  type ConversationSummary,
  type ConversationHistory,
} from "./api";
import {
  Action,
  Busy,
  Field,
  IconAction,
  Modal,
  Notice,
  Status,
  TextInput,
  UIContext,
  UIProvider,
} from "./ui";
import { useEvents } from "./event-state";
const Chat = lazy(() => import("./chat"));
const Admin = lazy(() => import("./admin"));
const Workspace = lazy(() => import("./workspace"));
const Preview = lazy(() => import("./preview"));
const Providers = lazy(() => import("./providers"));
const Events = lazy(() =>
  import("./events").then((m) => ({ default: m.Events })),
);
const pages = [
  ["dialogue", "対話", MessagesSquare],
  ["activity", "実行イベント", Activity],
  ["admin", "構成管理", Settings],
  ["workspace", "共有ファイル", Folder],
  ["providers", "LLM接続", Plug],
] as const;
type View = (typeof pages)[number][0];
class Boundary extends Component<{ children: ReactNode }, { error: string }> {
  state = { error: "" };
  static getDerivedStateFromError(e: unknown) {
    return { error: explain(e) };
  }
  render() {
    return this.state.error ? (
      <Notice error>
        {this.state.error}
        <Action run={() => this.setState({ error: "" })}>再試行</Action>
      </Notice>
    ) : (
      this.props.children
    );
  }
}
function App() {
  const [oauthCallback, setOAuthCallback] = useState(() => {
      const hash = location.hash;
      if (!hash.startsWith("#oauth=")) return "";
      history.replaceState(null, "", location.pathname + location.search);
      try {
        return decodeURIComponent(hash.slice(7).replace(/\+/g, "%20"));
      } catch {
        return "";
      }
    }),
    [widgetRevision, setWidgetRevision] = useState(0);
  const [session, setSession] = useState<Session | null>(null),
    [error, setError] = useState(""),
    [notice, setNotice] = useState<{ text: string; error: boolean } | null>(
      null,
    );
  const [view, setView] = useState<View>("dialogue"),
    [sidebar, setSidebar] = useState(false),
    [account, setAccount] = useState(false),
    [password, setPassword] = useState(""),
    [loginBusy, setLoginBusy] = useState(false);
  const [conversations, setConversations] = useState<ConversationSummary[]>([]),
    [cid, setCid] = useState<number | null>(null),
    [generating, setGenerating] = useState(false),
    [proposalId, setProposalId] = useState(""),
    [preview, setPreview] = useState("");
  const [visited, setVisited] = useState<Set<View>>(new Set(["dialogue"]));
  const notify = useCallback(
    (text: string, error = false) => setNotice(text ? { text, error } : null),
    [],
  );
  const refresh = useCallback(async () => {
    try {
      setSession(await request<Session>("/api/session"));
      setError("");
    } catch (e) {
      setError(explain(e));
    }
  }, []);
  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), 30000);
    return () => clearInterval(t);
  }, [refresh]);
  const logged = !!session?.authenticated;
  const eventState = useEvents(logged);
  const navigate = useCallback((v: View) => {
    setView(v);
    setVisited((prev) => new Set([...prev, v]));
    setSidebar(false);
  }, []);
  const selectConversation = (id: number) => {
    setCid(id);
    localStorage.setItem("curatorium-conversation", String(id));
    navigate("dialogue");
  };
  const refreshConversations = useCallback(async () => {
    const r = await chat<ConversationSummary[]>("conversations");
    setConversations(r);
    setCid((prev) =>
      r.some((x) => x.id === prev)
        ? prev
        : (r.find(
            (x) =>
              x.id === Number(localStorage.getItem("curatorium-conversation")),
          )?.id ??
          r[0]?.id ??
          null),
    );
  }, []);
  const elevate = async () => {
    await passkey("sudo");
    await refresh();
    notify("管理権限を有効化した。");
  };
  useEffect(() => {
    if (logged) {
      void refreshConversations().catch((e) => notify(explain(e), true));
      if (oauthCallback) navigate("providers");
    } else {
      setConversations([]);
      setCid(null);
      setProposalId("");
      setPreview("");
      setGenerating(false);
      setAccount(false);
    }
  }, [logged, refreshConversations, notify, navigate]);
  const openProposal = (id: string) => {
    setProposalId(id);
    navigate("admin");
  };
  const addConversation = async () => {
    const id = await chat("conversation_create");
    await refreshConversations();
    selectConversation(id);
  };
  return (
    <UIContext.Provider
      value={{
        notify,
        preview: setPreview,
        proposal: openProposal,
        revision: eventState.revision + widgetRevision,
        invalidateWidgets: () => setWidgetRevision((x) => x + 1),
        sudo: !!session?.sudo,
        elevate,
      }}
    >
      {!logged ? (
        <main className="login-screen">
          <section className="login-card">
            <KeyRound size={30} />
            <h1>
              {error
                ? "接続できない"
                : !session
                  ? "認証を確認中"
                  : session.initialized
                    ? "パスキーでログイン"
                    : "Curatoriumを初期化"}
            </h1>
            {error ? (
              <>
                <Notice error>{error}</Notice>
                <Action run={refresh}>接続を再試行</Action>
              </>
            ) : session ? (
              <>
                <p>
                  {session.initialized
                    ? "登録済みのパスキーで接続する。"
                    : "CLIに表示された初期化パスワードで最初のパスキーを登録する。"}
                </p>
                <form
                  className="form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (loginBusy) return;
                    setLoginBusy(true);
                    void (async () => {
                      try {
                        await passkey(
                          session.initialized ? "login" : "register",
                          session.initialized ? {} : { password },
                        );
                        setPassword("");
                        await refresh();
                      } catch (e) {
                        notify(explain(e), true);
                      } finally {
                        setLoginBusy(false);
                      }
                    })();
                  }}
                >
                  {!session.initialized && (
                    <Field label="初期化パスワード">
                      <TextInput
                        type="password"
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        required
                        autoComplete="off"
                      />
                    </Field>
                  )}
                  <Action
                    type="submit"
                    variant="solid"
                    colorPalette="blue"
                    disabled={loginBusy}
                  >
                    {session.initialized
                      ? "パスキーでログイン"
                      : "パスキーを登録"}
                  </Action>
                </form>
              </>
            ) : (
              <Busy />
            )}
            {notice && <Notice error={notice.error}>{notice.text}</Notice>}
          </section>
        </main>
      ) : (
        <div className="app-shell">
          {sidebar && (
            <button
              className="sidebar-backdrop"
              aria-label="メニューを閉じる"
              onClick={() => setSidebar(false)}
            />
          )}
          <aside
            className={"sidebar" + (sidebar ? " open" : "")}
            aria-label="メニュー"
          >
            <div className="brand">
              <span>Curatorium</span>
              <button
                className="mobile-only"
                aria-label="メニューを閉じる"
                onClick={() => setSidebar(false)}
              >
                <X size={18} />
              </button>
            </div>
            <nav className="main-nav">
              {pages.map(([key, label, Icon]) => (
                <button
                  key={key}
                  className={view === key ? "active" : ""}
                  aria-current={view === key ? "page" : undefined}
                  onClick={() => navigate(key)}
                >
                  <Icon size={18} />
                  {label}
                </button>
              ))}
            </nav>
            <div className="spread conversation-title">
              <span>会話</span>
              <IconAction
                label="新規会話"
                run={addConversation}
                disabled={generating}
              >
                <Plus size={18} />
              </IconAction>
            </div>
            <nav className="conversation-list" aria-label="会話一覧">
              {conversations.map((c) => (
                <button
                  key={c.id}
                  data-conversation={c.id}
                  className={
                    cid === c.id && view === "dialogue" ? "active" : ""
                  }
                  disabled={generating}
                  onClick={() => selectConversation(c.id)}
                >
                  {c.title || "新規会話"}
                </button>
              ))}
            </nav>
            <div className="account">
              <button
                className="account-toggle"
                onClick={() => setAccount(!account)}
                aria-expanded={account}
              >
                <ShieldCheck size={16} />
                {session?.sudo ? "管理権限 有効" : "認証済み"}
              </button>
              {account && (
                <div className="account-actions">
                  <Action run={elevate}>
                    <ShieldCheck size={14} />
                    管理権限を{session?.sudo ? "更新" : "有効化"}
                  </Action>
                  <Action
                    run={async () => {
                      await passkey("register");
                      notify("パスキーを追加した。");
                    }}
                  >
                    <KeyRound size={14} />
                    パスキーを追加
                  </Action>
                  <Action
                    run={async () => {
                      if (generating && cid !== null) {
                        const h = await chat<ConversationHistory>("history", {
                          conversation: cid,
                        }).catch(() => null);
                        if (h?.active)
                          await chat("cancel", {
                            conversation: cid,
                            request_id: h.active,
                          }).catch(() => {});
                      }
                      await auth("logout");
                      setOAuthCallback("");
                      await refresh();
                      notify("");
                    }}
                  >
                    <LogOut size={14} />
                    ログアウト
                  </Action>
                </div>
              )}
            </div>
          </aside>
          <main className="main">
            <header className="topbar">
              <div className="actions">
                <button
                  className="mobile-only menu-btn"
                  aria-label="メニュー"
                  onClick={() => setSidebar(true)}
                >
                  <Menu size={22} />
                </button>
                <h1>{pages.find((p) => p[0] === view)?.[1]}</h1>
              </div>
              {session?.sudo && <Status tone="teal">管理権限</Status>}
            </header>
            {error && (
              <Notice error>
                {error}
                <Action run={refresh}>接続を再試行</Action>
              </Notice>
            )}
            {notice && (
              <div className="global-notice">
                <Notice error={notice.error}>{notice.text}</Notice>
                <IconAction label="閉じる" run={() => setNotice(null)}>
                  <X size={16} />
                </IconAction>
              </div>
            )}
            <div className="view-area">
              {visited.has("dialogue") && (
                <section
                  className="view chat-view"
                  hidden={view !== "dialogue"}
                >
                  <Boundary>
                    <Suspense fallback={<Busy />}>
                      {cid !== null && (
                        <Chat
                          key={cid}
                          conversation={cid}
                          onBusy={setGenerating}
                          refreshConversations={refreshConversations}
                          active={view === "dialogue"}
                        />
                      )}
                    </Suspense>
                  </Boundary>
                </section>
              )}
              {visited.has("activity") && (
                <section className="view" hidden={view !== "activity"}>
                  <Boundary>
                    <Suspense fallback={<Busy />}>
                      <Events state={eventState} />
                    </Suspense>
                  </Boundary>
                </section>
              )}
              {visited.has("admin") && (
                <section className="view" hidden={view !== "admin"}>
                  <Boundary>
                    <Suspense fallback={<Busy />}>
                      <Admin
                        active={view === "admin"}
                        externalProposal={proposalId}
                        clearExternal={() => setProposalId("")}
                      />
                    </Suspense>
                  </Boundary>
                </section>
              )}
              {visited.has("workspace") && (
                <section className="view" hidden={view !== "workspace"}>
                  <Boundary>
                    <Suspense fallback={<Busy />}>
                      <Workspace active={view === "workspace"} />
                    </Suspense>
                  </Boundary>
                </section>
              )}
              {visited.has("providers") && (
                <section className="view" hidden={view !== "providers"}>
                  <Boundary>
                    <Suspense fallback={<Busy />}>
                      <Providers
                        active={view === "providers"}
                        oauthCallback={oauthCallback}
                        clearCallback={() => setOAuthCallback("")}
                      />
                    </Suspense>
                  </Boundary>
                </section>
              )}
            </div>
          </main>
          {preview && (
            <Modal
              title={"/shared/" + preview.replace(/^\/shared\//, "")}
              close={() => setPreview("")}
              wide
            >
              <Boundary>
                <Suspense fallback={<Busy />}>
                  <Preview path={preview} />
                </Suspense>
              </Boundary>
            </Modal>
          )}
        </div>
      )}
    </UIContext.Provider>
  );
}
createRoot(document.getElementById("root")!).render(
  <UIProvider>
    <App />
  </UIProvider>,
);

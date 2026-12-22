import {
  useState,
  useEffect,
  useRef,
  useLayoutEffect,
  lazy,
  Suspense,
} from "react";
import {
  Plus,
  Send,
  Square,
  Settings,
  Copy,
  Check as CheckIcon,
  X,
  Paperclip,
} from "lucide-react";
import {
  chat,
  request,
  explain,
  uploadFile,
  type Reply,
  type Usage,
  type ModelCatalog,
  type ConversationHistory,
  type MessageRecord,
} from "./api";
import {
  Action,
  IconAction,
  Modal,
  Field,
  Select,
  Notice,
  Busy,
  useUI,
} from "./ui";
const Markdown = lazy(() => import("./markdown"));
type Message = MessageRecord;
type Attachment = {
  file: File;
  path: string;
  state: "selected" | "uploading" | "done" | "error";
  status: string;
  controller: AbortController;
};
export default function Chat({
  conversation,
  onBusy,
  refreshConversations,
  active,
}: {
  conversation: number;
  onBusy: (v: boolean) => void;
  refreshConversations: () => Promise<void>;
  active: boolean;
}) {
  const { notify, proposal, revision, invalidateWidgets } = useUI();
  const [history, setHistory] = useState<Message[]>([]),
    [draft, setDraft] = useState(""),
    [usage, setUsage] = useState<Usage | null>(null),
    [activity, setActivity] = useState(""),
    [requestID, setRequestID] = useState<string | null>(null),
    [settings, setSettings] = useState(false),
    [selection, setSelection] = useState(""),
    [effort, setEffort] = useState(""),
    [models, setModels] = useState<ModelCatalog | null>(null),
    [attachments, setAttachments] = useState<Attachment[]>([]),
    [loaded, setLoaded] = useState(false),
    [streaming, setStreaming] = useState(false);
  const current = useRef<AbortController | null>(null),
    queue = useRef<Promise<unknown>>(Promise.resolve()),
    alive = useRef(true),
    input = useRef<HTMLTextAreaElement>(null),
    file = useRef<HTMLInputElement>(null),
    messages = useRef<HTMLDivElement>(null),
    stick = useRef(true),
    attached = useRef<Attachment[]>([]);
  const load = async () => {
    await queue.current.catch(() => {});
    const h = await chat<ConversationHistory>("history", { conversation });
    if (!alive.current || current.current) return;
    setHistory(h.messages ?? []);
    setUsage(h.usage ?? null);
    setRequestID(h.active ?? null);
    setActivity(h.active ? h.activity || "思考中" : "");
    setSelection(
      h.selection
        ? JSON.stringify({
            provider: h.selection.provider,
            model: h.selection.model,
          })
        : "",
    );
    setEffort(h.effort ?? "");
    setLoaded(true);
  };
  const catalog = async () => {
    const m = await chat<ModelCatalog>("models");
    if (alive.current) setModels(m);
  };
  useEffect(() => {
    alive.current = true;
    void load().catch((e) => notify(explain(e), true));
    void catalog().catch((e) => notify(explain(e), true));
    return () => {
      alive.current = false;
      current.current?.abort();
      attached.current.forEach((a) => a.controller.abort());
      onBusy(false);
    };
  }, [conversation]);
  useEffect(() => {
    if (active && !current.current && loaded) {
      void catalog().catch(() => {});
      void load().catch((e) => notify(explain(e), true));
    }
  }, [active]);
  useEffect(() => {
    if (requestID && !current.current)
      void load().catch((e) => notify(explain(e), true));
  }, [revision]);

  useLayoutEffect(() => {
    if (input.current) {
      input.current.style.height = "0px";
      input.current.style.height = input.current.scrollHeight + "px";
    }
  }, [draft, active]);
  useLayoutEffect(() => {
    if (stick.current && messages.current)
      messages.current.scrollTop = messages.current.scrollHeight;
  }, [history, activity, active]);
  const save = (s: string, e: string) => {
    setSelection(s);
    setEffort(e);
    queue.current = queue.current
      .catch(() => {})
      .then(() =>
        chat("conversation_settings", {
          conversation,
          selection: s ? JSON.parse(s) : null,
          effort: e || null,
        }),
      );
    void queue.current.catch((err) => notify(explain(err), true));
  };
  const choose = (files: FileList | null) => {
    const newFiles = Array.from(files ?? []).map((f): Attachment => ({
      file: f,
      path:
        "attachment/" +
        crypto.randomUUID() +
        "-" +
        encodeURIComponent(f.name).replace(/[()]/g, (c) =>
          c === "(" ? "%28" : "%29",
        ),
      state: "selected",
      status: "未アップロード",
      controller: new AbortController(),
    }));
    setAttachments((prev) => {
      attached.current = [...prev, ...newFiles];
      return attached.current;
    });
  };
  const update = (a: Attachment, patch: Partial<Attachment>) => {
    Object.assign(a, patch);
    if (alive.current) setAttachments([...attached.current]);
  };
  const transfer = async () => {
    for (const a of attached.current.filter(
      (x) => x.state === "selected" || x.state === "error",
    )) {
      a.controller = new AbortController();
      update(a, { state: "uploading", status: "読み込み中" });
      try {
        await uploadFile(
          a.file,
          a.path,
          (status) => update(a, { status }),
          a.controller.signal,
        );
        update(a, { state: "done", status: "添付済み" });
        invalidateWidgets();
      } catch (e) {
        update(a, { state: "error", status: explain(e) });
      }
    }
  };
  const send = async () => {
    if (
      requestID ||
      !loaded ||
      attached.current.some((a) => a.state !== "done")
    )
      return;
    const content = [
      draft.trim(),
      ...attached.current.map((a) => {
        const label = a.file.name.replace(/[\\\[\]\r\n]/g, " ");
        return (
          (/\.(png|jpe?g|gif|webp)$/i.test(a.file.name) ? "!" : "") +
          "[" +
          label +
          "](/shared/" +
          a.path +
          ")"
        );
      }),
    ]
      .filter(Boolean)
      .join("\n");
    if (!content) return;
    const id = crypto.randomUUID(),
      abort = new AbortController();
    current.current = abort;
    setRequestID(id);
    onBusy(true);
    setActivity("思考中");
    setStreaming(true);
    setDraft("");
    setAttachments([]);
    attached.current = [];
    stick.current = true;
    setHistory((h) => [
      ...h,
      { role: "user", content },
      { role: "assistant", content: "" },
    ]);
    let text = "",
      terminal = false;
    const answer = (next: Message) =>
      setHistory((h) => [...h.slice(0, -1), next]);
    try {
      await queue.current.catch(() => {});
      const r = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversation,
          text: content,
          selection: selection ? JSON.parse(selection) : null,
          effort: effort || null,
          request_id: id,
          stream: true,
        }),
        signal: abort.signal,
      });
      if (!r.ok || !r.body) throw new Error("request_failed");
      const reader = r.body.getReader(),
        decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const frame = await reader.read();
        buffer += decoder.decode(frame.value, { stream: !frame.done });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          const item = JSON.parse(line);
          if (!alive.current || current.current !== abort) return;
          if (item.event === "activity") setActivity(item.title);
          if (item.event === "usage") setUsage(item.usage);
          if (item.event === "text" || item.event === "delta") {
            text = item.event === "text" ? item.text : text + item.text;
            answer({ role: "assistant", content: text });
          }
          if (item.event === "result") {
            terminal = true;
            if (item.response.error)
              throw Object.assign(new Error(item.response.error), {
                detail: item.response.detail,
              });
            const a = item.response.ok;
            text = a.text;
            setUsage(a.usage);
            answer({
              role: "assistant",
              content: text,
              proposal_ids: a.proposal_ids,
            });
          }
        }
        if (frame.done) break;
      }
      if (!terminal) throw new Error("container_response_closed");
    } catch (e) {
      if (alive.current) {
        const msg = abort.signal.aborted ? "生成を中断した。" : explain(e);
        notify(msg, true);
        setHistory((h) => [
          ...h.filter((m) => m.content),
          { role: "error", content: msg },
        ]);
      }
    } finally {
      if (current.current === abort) {
        current.current = null;
        if (alive.current) {
          setStreaming(false);
          setRequestID(null);
          onBusy(false);
          setActivity("");
          await load().catch((e) => notify(explain(e), true));
          await refreshConversations().catch(() => {});
        }
      }
    }
  };
  const cancel = async () => {
    try {
      await chat("cancel", { conversation, request_id: requestID });
    } catch (e) {
      if (current.current) current.current.abort();
      else throw e;
    }
    if (!current.current) {
      setRequestID(null);
      await load();
    }
  };
  const options = [
    {
      value: "",
      label: models?.default ? "既定: " + models.default.model : "既定のモデル",
    },
    ...(models?.models ?? []).map((m: Reply) => ({
      value: JSON.stringify({ provider: m.provider, model: m.model }),
      label: m.provider + " / " + m.name,
    })),
  ];
  if (selection && !options.some((x) => x.value === selection))
    options.push({ value: selection, label: JSON.parse(selection).model });
  const fmt = (n: number) =>
    n >= 1000 ? Number((n / 1000).toFixed(1)) + "K" : String(n);
  return (
    <div className="chat-layout">
      <div className="chat-model-row">
        <button className="model-label" onClick={() => setSettings(true)}>
          {options.find((x) => x.value === selection)?.label ?? "既定のモデル"}
          {effort ? " · " + effort : ""}
          <Settings size={15} />
        </button>
        {usage && Number.isInteger(usage.input_tokens) && (
          <small>
            （{fmt(usage.input_tokens)} / キャッシュ済み{" "}
            {typeof usage.cached_tokens === "number" &&
            Number.isInteger(usage.cached_tokens)
              ? fmt(usage.cached_tokens)
              : "不明"}
            ）
          </small>
        )}
      </div>
      <div
        className="messages"
        id="messages"
        ref={messages}
        onScroll={(e) => {
          const x = e.currentTarget;
          stick.current = x.scrollHeight - x.scrollTop - x.clientHeight < 48;
        }}
      >
        <div className="message-column">
          {!loaded ? (
            <Busy />
          ) : !history.length ? (
            <div className="empty-chat">
              メッセージを入力して対話を開始する。
            </div>
          ) : (
            history.map((m, i) =>
              m.content ? (
                <MessageView
                  key={m.id ?? i}
                  message={m}
                  busy={streaming && i === history.length - 1}
                  proposal={proposal}
                />
              ) : null,
            )
          )}
        </div>
      </div>
      <div className="composer-area">
        {activity && (
          <div className="chat-activity" role="status">
            <span className="pulse" />
            {activity}
          </div>
        )}
        {attachments.length > 0 && (
          <div className="attachment-list">
            {attachments.map((a) => (
              <div className="attachment-chip" key={a.path}>
                <Paperclip size={14} />
                <div>
                  {a.file.name}
                  <small className={a.state === "error" ? "error" : ""}>
                    {a.status}
                  </small>
                </div>
                <IconAction
                  label="添付を除く"
                  run={() => {
                    a.controller.abort();
                    attached.current = attached.current.filter((x) => x !== a);
                    setAttachments([...attached.current]);
                  }}
                >
                  <X size={15} />
                </IconAction>
              </div>
            ))}
            {attachments.some(
              (a) => a.state === "selected" || a.state === "error",
            ) && <Action run={transfer}>アップロード</Action>}
          </div>
        )}
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <input
            ref={file}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              choose(e.target.files);
              e.target.value = "";
            }}
          />
          <IconAction
            id="chat-attachment-open"
            label="ファイルを添付"
            run={() => file.current?.click()}
            disabled={!!requestID}
          >
            <Plus size={22} />
          </IconAction>
          <textarea
            id="chat-input"
            ref={input}
            aria-label="メッセージ"
            rows={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="メッセージを入力…"
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void send();
              }
            }}
          />
          {requestID ? (
            <IconAction id="stop-chat" label="中断" run={cancel}>
              <Square size={20} />
            </IconAction>
          ) : (
            <Action
              id="send-chat"
              type="submit"
              title="送信"
              aria-label="送信"
              colorPalette="blue"
              variant="solid"
              disabled={
                !loaded ||
                (!draft.trim() && !attachments.length) ||
                attachments.some((a) => a.state !== "done")
              }
            >
              <Send size={18} />
            </Action>
          )}
        </form>
      </div>
      {settings && (
        <Modal title="会話設定" close={() => setSettings(false)}>
          <Field label="会話モデル">
            <Select
              id="chat-model"
              value={selection}
              options={options}
              onChange={(s) => save(s, effort)}
              disabled={!!requestID}
            />
          </Field>
          <Field label="推論 effort">
            <Select
              id="chat-effort"
              value={effort}
              options={[
                { value: "", label: "既定" },
                "none",
                "minimal",
                "low",
                "medium",
                "high",
                "xhigh",
              ]}
              onChange={(e) => save(selection, e)}
              disabled={!!requestID}
            />
          </Field>
          <Action run={catalog}>モデル一覧を更新</Action>
          {Object.entries(models?.errors ?? {}).map(([p, e]) => (
            <Notice key={p} error>
              {p}: {typeof e === "string" ? e : JSON.stringify(e)}
            </Notice>
          ))}
          <Action
            colorPalette="red"
            disabled={!!requestID}
            run={async () => {
              if (confirm("対話履歴を消去するか。")) {
                await chat("clear_history", { conversation });
                await load();
                await refreshConversations();
                setSettings(false);
              }
            }}
          >
            履歴消去
          </Action>
        </Modal>
      )}
    </div>
  );
}
function MessageView({
  message: m,
  busy,
  proposal,
}: {
  message: Message;
  busy: boolean;
  proposal: (id: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <article className={"message " + m.role}>
      <div className="message-role">
        {m.role === "user"
          ? "あなた"
          : m.role === "assistant"
            ? "Curatorium"
            : "エラー"}
        {m.id ? " · " + m.id : ""}
      </div>
      <div className="bubble">
        {m.role === "error" ? (
          m.content
        ) : (
          <Suspense fallback={<div className="plain-message">{m.content}</div>}>
            <Markdown
              content={m.content + (m.detail ? "：" + m.detail : "")}
              rich={!busy}
            />
          </Suspense>
        )}
      </div>
      {m.proposal_ids?.map((id) => (
        <Action key={id} run={() => proposal(id)}>
          提案を確認 · {id.slice(0, 12)}
        </Action>
      ))}
      {m.role !== "error" && !busy && (
        <div className="message-tools">
          <IconAction
            label={copied ? "コピー済み" : "コピー"}
            run={async () => {
              await navigator.clipboard.writeText(m.content);
              setCopied(true);
              setTimeout(() => setCopied(false), 1800);
            }}
          >
            {copied ? <CheckIcon size={15} /> : <Copy size={15} />}
          </IconAction>
        </div>
      )}
    </article>
  );
}

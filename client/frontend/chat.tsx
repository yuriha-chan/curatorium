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
  Folder,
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
  type AgentQuestion,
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
  TextInput,
  useUI,
} from "./ui";
const Markdown = lazy(() => import("./markdown"));
type Message = MessageRecord;
const nativeFieldSizing = CSS.supports("field-sizing", "content");
function resizeInput(input: HTMLTextAreaElement) {
  if (nativeFieldSizing) return;
  input.style.height = "0px";
  input.style.height = input.scrollHeight + "px";
}
type Attachment = {
  file: File;
  path: string;
  state: "selected" | "uploading" | "done" | "error";
  status: string;
  controller: AbortController;
};
export default function Chat({
  conversation,
  title,
  onSelect,
  refreshConversations,
  openWorkspace,
  historyRevision,
  active,
}: {
  conversation: number;
  title: string;
  onSelect: (id:number)=>void;
  refreshConversations: () => Promise<void>;
  openWorkspace: () => void;
  historyRevision: number;
  active: boolean;
}) {
  const { notify, proposal, refreshWorkspaceListing } = useUI();
  const [history, setHistory] = useState<Message[]>([]),
    [hasText, setHasText] = useState(false),
    [usage, setUsage] = useState<Usage | null>(null),
    [activity, setActivity] = useState(""),
    [requestID, setRequestID] = useState<string | null>(null),
    [settings, setSettings] = useState(false),
    [titleDraft, setTitleDraft] = useState(title),
    [selection, setSelection] = useState(""),
    [effort, setEffort] = useState(""),
    [models, setModels] = useState<ModelCatalog | null>(null),
    [attachments, setAttachments] = useState<Attachment[]>([]),
    [loaded, setLoaded] = useState(false),
    [streaming, setStreaming] = useState(false),
    [partial, setPartial] = useState(""),
    [agentState, setAgentState] = useState("idle"),
    [provisioning,setProvisioning] = useState(false),
    [question, setQuestion] = useState<AgentQuestion | null>(null);
  const current = useRef<AbortController | null>(null),
    queue = useRef<Promise<unknown>>(Promise.resolve()),
    alive = useRef(true),
    input = useRef<HTMLTextAreaElement>(null),
    file = useRef<HTMLInputElement>(null),
    messages = useRef<HTMLDivElement>(null),
    stick = useRef(true),
    attached = useRef<Attachment[]>([]);
  useEffect(() => {
    setTitleDraft(title);
  }, [title]);
  const load = async (attach=true) => {
    await queue.current.catch(() => {});
    const h = await chat<ConversationHistory>("history", { conversation });
    if (!alive.current || current.current) return;
    setHistory(h.messages ?? []);
    setUsage(h.usage ?? null);
    setRequestID(h.active ?? null);
    setActivity(h.activity ?? "");
    setPartial(h.partial ?? "");
    setAgentState(h.state ?? "idle");
    setProvisioning(!!h.provisioning);
    setQuestion(h.question ?? null);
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
    if (attach && h.active && active && !current.current)
      void observe(h.active, {op:"watch", conversation, request_id:h.active, stream:true, after_message:h.messages?.at(-1)?.id});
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
    };
  }, [conversation]);
  useEffect(() => {
    if (active && !current.current && loaded) {
      void catalog().catch(() => {});
      void load().catch((e) => notify(explain(e), true));
    }
  }, [active]);
  useEffect(() => {
    if (active && !current.current && loaded)
      void load().catch(() => {});
  }, [historyRevision]);
  useEffect(() => {
    if (!active || (!requestID && agentState !== "creating")) return;
    // Reconnect an independently running agent or observe environment creation.
    const t = window.setInterval(() => { if (!current.current) void load().catch(() => {}); }, 1000);
    return () => window.clearInterval(t);
  }, [requestID, agentState, active]);

  useLayoutEffect(() => {
    if (active && input.current) resizeInput(input.current);
  }, [active]);
  useLayoutEffect(() => {
    if (stick.current && messages.current)
      messages.current.scrollTop = messages.current.scrollHeight;
  }, [history, partial, activity, active]);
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
        "attachment/" + conversation + "/" +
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
        refreshWorkspaceListing();
      } catch (e) {
        update(a, { state: "error", status: explain(e) });
      }
    }
  };
  const observe = async (id: string, payload: Reply) => {
    if (current.current) return;
    const abort = new AbortController();
    current.current = abort;
    setRequestID(id);
    setStreaming(true);
    let terminal = false;
    try {
      await queue.current.catch(() => {});
      const r = await fetch("/api/chat", {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify(payload), signal:abort.signal,
      });
      if (!r.ok || !r.body) throw new Error("request_failed");
      const reader = r.body.getReader(), decoder = new TextDecoder();
      let buffer = "";
      while (true) {
        const frame = await reader.read();
        buffer += decoder.decode(frame.value, {stream:!frame.done});
        let nl: number;
        while ((nl=buffer.indexOf("\n")) !== -1) {
          const line=buffer.slice(0,nl); buffer=buffer.slice(nl+1);
          if (!line) continue;
          const item=JSON.parse(line);
          if (!alive.current || current.current !== abort) return;
          if (item.event === "activity") setActivity(item.title);
          if (item.event === "usage") setUsage(item.usage);
          if (item.event === "message") {
            const message: Message = item.message;
            setHistory(previous=>previous.some(m=>m.id===message.id) ? previous : [...previous,message]);
          }
          if (item.event === "text") setPartial(item.text);
          if (item.event === "delta") setPartial(p=>p+item.text);
          if (item.event === "state") { setAgentState(item.state); setQuestion(item.question ?? null); }
          if (item.event === "result") {
            terminal=true;
            if (item.response.error) throw Object.assign(new Error(item.response.error),{detail:item.response.detail});
            setPartial(item.response.ok?.text ?? "");
            setUsage(item.response.ok?.usage ?? null);
          }
        }
        if (frame.done) break;
      }
      if (!terminal) throw new Error("container_response_closed");
    } catch (e) {
      if (alive.current && !abort.signal.aborted && terminal) notify(explain(e),true);
    } finally {
      if (current.current === abort) {
        current.current=null;
        if (alive.current) {
          setStreaming(false);
          await load(false).catch((e)=>notify(explain(e),true));
          await refreshConversations().catch(()=>{});
        }
      }
    }
  };
  const syncInput = (field: HTMLTextAreaElement) => {
    resizeInput(field);
    const nonempty = field.value.trim() !== "";
    if (nonempty !== hasText) setHasText(nonempty);
  };
  const send = async () => {
    const field = input.current;
    if (!field || !loaded || provisioning || attached.current.some(a=>a.state!=="done")) return;
    const text = field.value;
    const clearInput = () => {
      if (field.value !== text) return;
      field.value = "";
      resizeInput(field);
      setHasText(false);
    };
    const content = [text.trim(),...attached.current.map(a=>{
      const label=a.file.name.replace(/[\\\[\]\r\n]/g," ");
      return (/\.(png|jpe?g|gif|webp)$/i.test(a.file.name)?"!":"")+"["+label+"](/shared/"+a.path+")";
    })].filter(Boolean).join("\n");
    if (!content) return;
    if (requestID) {
      await chat(question ? "answer" : "steer",{conversation,text:content,...(question?{question_id:question.id}:{})});
      setQuestion(null);
      setHistory(h=>[...h,{role:"user",content}]);
      clearInput(); setAttachments([]); attached.current=[];
      return;
    }
    const id=crypto.randomUUID();
    clearInput(); setAttachments([]); attached.current=[];
    setActivity("思考中"); setPartial(""); setAgentState("running");
    setHistory(h=>[...h,{role:"user",content}]);
    stick.current=true;
    await observe(id,{conversation,text:content,selection:selection?JSON.parse(selection):null,
                      effort:effort||null,request_id:id,stream:true,after_message:history.at(-1)?.id});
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
        <IconAction label="この対話の共有ディレクトリを開く" run={openWorkspace} disabled={provisioning}>
          <Folder size={18} />
        </IconAction>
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
                  busy={false}
                  proposal={proposal}
                />
              ) : null,
            )
          )}
          {partial && <MessageView message={{role:"assistant",content:partial}} busy={streaming} proposal={proposal}/>}
        </div>
      </div>
      <div className="composer-area">
        {provisioning && agentState==="failed" && <Notice error>実行環境の生成に失敗した。<Action run={async()=>{await chat("retry_create",{conversation});await load();}}>再試行</Action></Notice>}
        {question && <div className="agent-question">
          <strong>{question.text}</strong>
          <div className="actions">{question.options.map(option=><Action key={option} run={async ()=>{
            await chat("answer",{conversation,text:option,question_id:question.id}); setQuestion(null);
          }}>{option}</Action>)}</div>
        </div>}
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
            void send().catch(e=>notify(explain(e),true));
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
            disabled={provisioning}
          >
            <Plus size={22} />
          </IconAction>
          <textarea
            id="chat-input"
            ref={input}
            aria-label="メッセージ"
            rows={1}
            onInput={(e) => syncInput(e.currentTarget)}
            placeholder={question ? "回答を入力…" : requestID ? "追加指示を入力…" : "メッセージを入力…"}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void send().catch(e=>notify(explain(e),true));
              }
            }}
          />
          {requestID && <IconAction id="stop-chat" label="中断" run={cancel}><Square size={20}/></IconAction>}
          <Action id="send-chat" type="submit" title={requestID ? "追加指示" : "送信"} aria-label="送信"
            variant="solid" disabled={!loaded || provisioning ||
            (!hasText && !attachments.length) || attachments.some(a=>a.state!=="done")}>
            <Send size={18}/>
          </Action>
        </form>
      </div>
      {settings && (
        <Modal title="会話設定" close={() => setSettings(false)}>
          <Field label="タイトル">
            <TextInput value={titleDraft} onChange={(e) => setTitleDraft(e.target.value)} />
          </Field>
          <Action
            disabled={!titleDraft.trim() || titleDraft.trim() === title}
            run={async () => {
              await chat("conversation_rename", {conversation, title:titleDraft.trim()});
              await refreshConversations();
              notify("タイトルを変更した。");
            }}
          >タイトルを変更</Action>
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
          <Action disabled={provisioning} run={async()=>{const id=await chat<number>("fork",{conversation}); await refreshConversations(); onSelect(id);}}>会話をフォーク</Action>
          <Action tone="danger" disabled={!!requestID} run={async()=>{if(confirm("エージェントと専用 /data を削除するか。共有ファイルは残る。")) {await chat("conversation_delete",{conversation}); await refreshConversations();}}}>エージェントを削除</Action>
          {Object.entries(models?.errors ?? {}).map(([p, e]) => (
            <Notice key={p} error>
              {p}: {typeof e === "string" ? e : JSON.stringify(e)}
            </Notice>
          ))}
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
            : m.role === "agent"
              ? `エージェント ${m.sender}`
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

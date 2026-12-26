import { useEffect, useState, lazy, Suspense } from "react";
import {
  GitPullRequest,
  GitCommit,
  MessageSquare,
  ShieldCheck,
  CheckCircle,
  ArrowLeft,
  ArrowRight,
} from "lucide-react";
import { admin, explain, localTime, type Reply } from "./api";
import {
  Action,
  Area,
  Busy,
  Toggle,
  Empty,
  Field,
  Notice,
  Panel,
  Raw,
  Refresh,
  Status,
  Tabs,
  TextInput,
  useUI,
} from "./ui";
import {
  changeNames,
  proposalStates,
  privilegeLabel,
  selectorLabel,
  runLabel,
} from "./config";
import { Manifest } from "./definition";
import { diffLines } from "diff";
const Markdown = lazy(() => import("./markdown"));
export function Change({ c, before }: { c: Reply; before?: Reply }) {
  const label = (v: unknown) =>
    v !== null && typeof v === "object"
      ? selectorLabel(v as Reply)
      : String(v ?? "");
  const changes = (add: string[], remove: string[]) => (
    <div className="flag-diff">
      {add.map((p) => (
        <div key={"+" + p} className="added">
          + {privilegeLabel(p)}
        </div>
      ))}
      {remove.map((p) => (
        <div key={"-" + p} className="removed">
          − {privilegeLabel(p)}
        </div>
      ))}
    </div>
  );
  return (
    <div className="change">
      <div className="spread">
        <strong>{changeNames[c.action] ?? c.action}</strong>
        <span>
          {["define_subtype", "destroy_subtype", "subtype_privilege"].includes(
            c.action,
          )
            ? selectorLabel({ type: c.type, subtype: c.name })
            : c.manifest?.name ?? c.name ?? c.type}
        </span>
      </div>
      {c.action === "define" ? (
        before ? (
          <DefinitionDiff before={before} after={c.manifest} />
        ) : (
          <Manifest m={c.manifest} />
        )
      ) : c.action === "define_subtype" ? (
        <div className="form">
          <small>
            {Object.hasOwn(c, "workspace_allocatable")
              ? "動的割り当て範囲"
              : "動的割り当て範囲は型を継承"}
          </small>
          {Object.hasOwn(c, "workspace_allocatable") &&
            (Object.keys(c.workspace_allocatable ?? {}).length ? (
              Object.entries<Reply>(c.workspace_allocatable).map(
                ([path, mode]) => (
                  <div key={path}>
                    /shared{path ? "/" + path : ""} ({String(mode)})
                  </div>
                ),
              )
            ) : (
              <div>動的割り当てなし</div>
            ))}
          {typeof c.security === "string" && <pre>{c.security}</pre>}
        </div>
      ) : c.action === "destroy_subtype" ? (
        <Status tone="danger">削除</Status>
      ) : c.action === "subtype_privilege" ? (
        <>
          <small>サブタイプ許可</small>
          {changes(c.added_allow ?? c.allow ?? [], c.removed_allow ?? [])}
          <small>サブタイプ禁止</small>
          {changes(c.added_deny ?? c.deny ?? [], c.removed_deny ?? [])}
        </>
      ) : c.action === "privilege" ? (
        changes(c.added ?? c.privileges ?? [], c.removed ?? [])
      ) : c.action === "instance_privilege" ? (
        <>
          <small>個別許可</small>
          {changes(c.added_allow ?? c.allow ?? [], c.removed_allow ?? [])}
          <small>個別禁止</small>
          {changes(c.added_deny ?? c.deny ?? [], c.removed_deny ?? [])}
        </>
      ) : [
          "access",
          "message_access",
          "instance_access",
          "instance_message_access",
        ].includes(c.action) ? (
        <div className="edge">
          <strong>{label(c.from)}</strong>
          <ArrowRight size={16} />
          <strong>{label(c.to)}</strong>
          {(c.action === "access" || c.action === "instance_access") && <small>{(c.scope ?? ["basic"]).join(", ")}</small>}
          <Status tone={c.allow ? "success" : "danger"}>
            {c.allow === null
              ? "指定を撤回"
              : c.allow
                ? "許可"
                : c.action.startsWith("instance")
                  ? "禁止"
                  : "撤回"}
          </Status>
        </div>
      ) : c.action === "state" ? (
        <Status tone={c.running ? "success" : "neutral"}>
          {runLabel(c.running)}
        </Status>
      ) : c.action === "scheduler" ? (
        <p>
          {c.settings
            ? c.settings.decider +
              " · " +
              c.settings.minutes +
              " 分ごと → " +
              c.settings.targets.join(", ")
            : "無効"}
        </p>
      ) : c.action === "hooks" ? (
        <p>{c.targets.join(", ")}</p>
      ) : c.action === "instantiate" ? (
        <p>
          {c.type}/{c.instance} ·{" "}
          {c.subtype ? "サブタイプ " + c.subtype : "直接所属"}
        </p>
      ) : null}
      <Raw value={c} />
    </div>
  );
}
function DefinitionDiff({ before, after }: { before: Reply; after: Reply }) {
  const files = (m: Reply): Record<string, string> => ({
    ...Object.fromEntries(
      Object.entries(m.files ?? {}).map(([k, v]) => ["src/" + k, v]),
    ),
    "security.md": m.security ?? "",
    ...(m.protocol ? { protocol: m.protocol } : {}),
    ...(m.build
      ? {
          Containerfile: m.build.containerfile,
          ...Object.fromEntries(
            Object.entries(m.build.context ?? {}).map(([k, v]) => [
              "context/" + k,
              v,
            ]),
          ),
        }
      : {}),
  });
  const old = files(before),
    next = files(after);
  const names = [
    ...new Set([...Object.keys(old), ...Object.keys(next)]),
  ].filter((n) => old[n] !== next[n]);
  const fields: [string, string, unknown, unknown][] = [
    ["kind", "種類", before.kind, after.kind],
    ["scopes", "接続スコープ", before.kind === "service" ? before.scopes ?? ["basic"] : [], after.kind === "service" ? after.scopes ?? ["basic"] : []],
    ["runtime", "ランタイム", before.runtime, after.runtime],
    ["command", "起動コマンド", before.command, after.command],
    ["endpoint", "エンドポイント", before.endpoint, after.endpoint],
    ["network", "外部IPネットワーク", before.network, after.network],
    ["shared", "共有RPC", before.shared, after.shared],
    [
      "workspace",
      "共有マウント",
      before.workspace ?? {},
      after.workspace ?? {},
    ],
    [
      "instantiable",
      "インスタンス化",
      before.instantiable ?? false,
      after.instantiable ?? false,
    ],
    [
      "trace",
      "接続イベント",
      before.trace_connections ?? true,
      after.trace_connections ?? true,
    ],
    ["build", "ビルド", !!before.build, !!after.build],
    [
      "build_network",
      "ビルド時HTTP(S)プロキシ",
      before.build?.network ?? false,
      after.build?.network ?? false,
    ],
  ];
  const display = (x: unknown) =>
    x === null || x === undefined
      ? "なし"
      : typeof x === "boolean"
        ? x
          ? "有効"
          : "無効"
        : typeof x === "object"
          ? JSON.stringify(x)
          : String(x);
  return (
    <div className="form">
      {fields
        .filter(([, , a, b]) => JSON.stringify(a) !== JSON.stringify(b))
        .map(([key, label, a, b]) => (
          <div key={key} className="flag-diff">
            <strong>{label}</strong>
            <div className="removed">− {display(a)}</div>
            <div className="added">+ {display(b)}</div>
          </div>
        ))}
      {names.map((n) => (
        <details key={n} open>
          <summary>{n}</summary>
          <pre className="diff">
            {diffLines(old[n] ?? "", next[n] ?? "").map((part, i) => (
              <span
                key={i}
                className={part.added ? "added" : part.removed ? "removed" : ""}
              >
                {part.value}
              </span>
            ))}
          </pre>
        </details>
      ))}
      <details>
        <summary>変更後の定義全体</summary>
        <Manifest m={after} />
      </details>
    </div>
  );
}
function ManualReview({
  submit,
}: {
  submit: (review: string) => Promise<void>;
}) {
  const [text, setText] = useState("");
  return (
    <>
      <Field label="手動レビュー">
        <Area value={text} onChange={(e) => setText(e.target.value)} rows={5} />
      </Field>
      <Action
        disabled={!text.trim()}
        run={async () => {
          await submit(text);
          setText((current) => (current === text ? "" : current));
        }}
      >
        レビューを記録
      </Action>
    </>
  );
}

export default function Proposal({
  id,
  close,
  reload,
  draft,
  epoch,
  title,
  clearDraft,
  merge,
}: {
  id: string;
  close: () => void;
  reload: () => Promise<unknown>;
  draft: Reply[];
  epoch: number | null;
  title: string;
  clearDraft: () => void;
  merge: (
    op: string,
    args: Reply,
    done: (v: string) => Promise<void>,
  ) => Promise<void>;
}) {
  const { notify } = useUI();
  const [p, setP] = useState<Reply | null>(null),
    [error, setError] = useState(""),
    [tab, setTab] = useState("conversation"),
    [comment, setComment] = useState(""),
    [language, setLanguage] = useState(""),
    [length, setLength] = useState(""),
    [includeRelatedImplementation, setIncludeRelatedImplementation] = useState(false),
    [before, setBefore] = useState<Record<string, Reply>>({});
  const load = async (commit?: string) => {
    setError("");
    const x = await admin("proposal", { id, commit: commit ?? null });
    if (!x) throw new Error("提案が見つからない。");
    setP(x);
    setBefore(x.before_definitions ?? {});
  };
  useEffect(() => {
    setP(null);
    void load().catch((e) => setError(explain(e)));
  }, [id]);
  if (error)
    return (
      <>
        <Action run={close}>
          <ArrowLeft size={16} />
          戻る
        </Action>
        <Notice error>{error}</Notice>
      </>
    );
  if (!p) return <Busy />;
  const pending = p.status === "pending",
    required = p.review_required,
    canApprove =
      pending &&
      !p.stale &&
      (!required || (p.review && p.review_epoch === p.epoch));
  const timeline = [
    ...(p.versions ?? []).map((x: Reply) => ({
      ...x,
      kind: "version",
      time: x.created,
    })),
    ...(p.thread_reviews ?? p.reviews ?? []).map((x: Reply) => ({
      ...x,
      kind: "review",
      time: x.at,
    })),
    ...(p.comments ?? []).map((x: Reply) => ({
      ...x,
      kind: "comment",
      time: x.at,
    })),
    ...(p.decided
      ? [
          {
            kind: "decision",
            time: p.decided,
            actor: "root",
            status: p.status,
            commit: p.selected,
          },
        ]
      : []),
  ].sort((a, b) => a.time - b.time);
  const decide = async (approve: boolean) => {
    if (
      !confirm(
        approve
          ? "表示された候補とレビューを承認するか。"
          : "提案を拒否するか。",
      )
    )
      return;
    const digest =
      approve && p.review
        ? Array.from(
            new Uint8Array(
              await crypto.subtle.digest(
                "SHA-256",
                new TextEncoder().encode(p.review),
              ),
            ),
            (b) => b.toString(16).padStart(2, "0"),
          ).join("")
        : null;
    await admin("decide", {
      id,
      commit: p.commit,
      approve,
      review_digest: digest,
      expected_epoch: p.epoch,
    });
    await reload();
    await load();
  };
  return (
    <div className="proposal-page">
      <div className="spread">
        <Action variant="ghost" run={close}>
          <ArrowLeft size={16} />
          提案一覧
        </Action>
        <Refresh run={() => load(p.commit)} />
      </div>
      <div className="pr-header">
        <div className="actions">
          <GitPullRequest size={24} />
          <h2>{p.title}</h2>
        </div>
        <div className="actions">
          <Status
            tone={
              p.status === "approved"
                ? "success"
                : p.status === "rejected"
                  ? "danger"
                  : "info"
            }
          >
            {proposalStates[p.status] ?? p.status}
          </Status>
          <span>
            {p.thread_actor ?? p.actor} · {localTime(p.created)}
          </span>
          <code>{p.commit.slice(0, 12)}</code>
          {p.stale && <Status tone="warning">要統合</Status>}
        </div>
        {pending && (
          <div className="actions">
            <Action
              tone="success"
              variant="solid"
              disabled={!canApprove}
              run={() => decide(true)}
            >
              <CheckCircle size={16} />
              この提案を承認
            </Action>
            <Action tone="danger" run={() => decide(false)}>
              拒否
            </Action>
            {!canApprove && (
              <small>
                {p.stale
                  ? "現在の構成との統合が必要"
                  : "この候補のレビューが必要"}
              </small>
            )}
          </div>
        )}
      </div>
      <Tabs
        items={[
          ["conversation", "議論・履歴"],
          ["changes", "変更内容 (" + p.changes.length + ")"],
        ]}
        active={tab}
        select={setTab}
      />
      {tab === "changes" ? (
        <div className="form">
          {p.changes.map((c: Reply, i: number) => (
            <Change key={i} c={c} before={before[c.manifest?.name]} />
          ))}
        </div>
      ) : (
        <div className="pr-timeline">
          {timeline.map((e, i) => (
            <div className="pr-event" key={e.kind + ":" + i}>
              <span className="timeline-icon">
                {e.kind === "version" ? (
                  <GitCommit size={18} />
                ) : e.kind === "review" ? (
                  <ShieldCheck size={18} />
                ) : e.kind === "decision" ? (
                  <CheckCircle size={18} />
                ) : (
                  <MessageSquare size={18} />
                )}
              </span>
              <div className="pr-event-content">
                <div className="spread">
                  <strong>
                    {e.actor} ·{" "}
                    {e.kind === "version"
                      ? "候補コミット"
                      : e.kind === "review"
                        ? "セキュリティレビュー"
                        : e.kind === "decision"
                          ? "決定"
                          : "コメント"}
                  </strong>
                  <small>{localTime(e.time)}</small>
                </div>
                {e.commit && (
                  <button
                    className="commit-link"
                    onClick={() =>
                      void load(e.commit).catch((e) => notify(explain(e), true))
                    }
                  >
                    {e.commit.slice(0, 12)}{" "}
                    {e.commit === p.commit ? "（表示中）" : ""}
                    {e.commit === p.latest ? "（最新）" : ""}
                  </button>
                )}
                {e.kind === "review" && <small>epoch {e.epoch}</small>}
                {(e.review || e.body) && (
                  <Suspense fallback={<pre>{e.review || e.body}</pre>}>
                    <Markdown content={e.review || e.body} rich={e.kind !== "review"} />
                  </Suspense>
                )}
                {e.kind === "decision" && (
                  <Status>{proposalStates[e.status] ?? e.status}</Status>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
      <Panel title="コメント">
        <div className="form">
          <Area
            value={comment}
            onChange={(e) => setComment(e.target.value)}
            placeholder="コメントを追加"
            rows={4}
          />
          <Action
            disabled={!comment.trim()}
            run={async () => {
              await admin("thread_comment", {
                id,
                commit: p.commit,
                body: comment,
              });
              setComment("");
              await load(p.commit);
            }}
          >
            送信
          </Action>
        </div>
      </Panel>
      {pending && (
        <Panel title="承認前の操作">
          <div className="form">
            {p.stale ? (
              <Action
                run={() =>
                  merge(
                    "merge_proposal",
                    { id, commit: p.commit },
                    async () => {
                      await load();
                      await reload();
                    },
                  )
                }
              >
                現在の構成と統合
              </Action>
            ) : required ? (
              <>
                <div className="field-grid">
                  <Field label="レビュー言語（任意）">
                    <TextInput
                      value={language}
                      onChange={(e) => setLanguage(e.target.value)}
                      placeholder="日本語"
                    />
                  </Field>
                  <Field label="レビューの分量（任意）">
                    <TextInput
                      value={length}
                      onChange={(e) => setLength(e.target.value)}
                      placeholder="要点のみ"
                    />
                  </Field>
                </div>
                <Toggle checked={includeRelatedImplementation} onChange={setIncludeRelatedImplementation}>
                  関連コンテナの実装をレビューコンテキストに含める
                </Toggle>
                <Action
                  run={async () => {
                    await admin("review", {
                      id,
                      commit: p.commit,
                      language: language.trim() || null,
                      length: length.trim() || null,
                      include_related_implementation: includeRelatedImplementation,
                    });
                    await load(p.commit);
                  }}
                >
                  レビューを生成
                </Action>
                <ManualReview
                  key={`${id}:${p.commit}:${p.epoch}`}
                  submit={async (review) => {
                    await admin("submit_review", {
                      id,
                      commit: p.commit,
                      expected_epoch: p.epoch,
                      review,
                    });
                    await load(p.commit);
                  }}
                />
              </>
            ) : (
              <p>起動・停止のみのためレビューは不要。</p>
            )}
            {draft.length > 0 && (
              <Action
                run={async () => {
                  await admin("propose", {
                    thread: id,
                    changes: draft,
                    title: title.trim() || p.title,
                    expected_epoch: epoch,
                  });
                  clearDraft();
                  await reload();
                  await load();
                }}
              >
                下書きをこのスレッドに追加
              </Action>
            )}
          </div>
        </Panel>
      )}
    </div>
  );
}

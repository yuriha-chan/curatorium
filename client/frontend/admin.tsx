import { useEffect, useState, type ReactNode } from "react";
import { Group } from "@chakra-ui/react";
import {
  Box as BoxIcon,
  GitPullRequest,
  ArrowRight,
  Plus,
  Play,
  Square,
  Trash2,
  Settings2,
  GitBranch,
  KeyRound,
  Moon,
} from "lucide-react";
import { admin, explain, localTime, type Reply } from "./api";
import {
  Action,
  Area,
  Busy,
  Check,
  Empty,
  Field,
  Modal,
  Notice,
  Panel,
  Raw,
  Refresh,
  Select,
  Status,
  Tabs,
  TextInput,
  useUI,
} from "./ui";
import {
  address,
  changeNames,
  draftStatus,
  kindLabel,
  privilegeNames,
  privilegeLabel,
  proposalStates,
  runtimeLabel,
  selectorLabel,
  selectorKey,
} from "./config";
import { DefinitionEditor, Manifest } from "./definition";
import Proposal, { Change } from "./proposals";
import { Secrets, Remotes, Audit } from "./management";
const tabs: [string, string][] = [
  ["containers", "コンテナ"],
  ["connections", "接続・スケジュール"],
  ["proposals", "提案"],
  ["secrets", "シークレット"],
  ["remotes", "配信"],
  ["audit", "監査"],
  ["advanced", "詳細操作"],
];
type DialogState = { title: string; body: ReactNode };
export default function Admin({
  active,
  externalProposal,
  clearExternal,
  proposeRemoteMerge,
}: {
  active: boolean;
  externalProposal: string;
  clearExternal: () => void;
  proposeRemoteMerge: (name: string, commit: string) => Promise<void>;
}) {
  const { sudo, elevate, notify } = useUI();
  const [tab, setTab] = useState("containers"),
    [status, setStatus] = useState<Reply | null>(null),
    [proposals, setProposals] = useState<Reply[]>([]),
    [draft, setDraft] = useState<Reply[]>([]),
    [epoch, setEpoch] = useState<number | null>(null),
    [title, setTitle] = useState(""),
    [dialog, setDialog] = useState<DialogState | null>(null),
    [id, setId] = useState(""),
    [json, setJSON] = useState(""),
    [instanceFilters, setInstanceFilters] = useState<Record<string, string>>({}),
    [draftOpen, setDraftOpen] = useState(true);
  const refresh = async () => {
    const s = await admin("status");
    setStatus(s);
    setProposals(await admin("proposals"));
    return s;
  };
  useEffect(() => {
    if (active) void refresh().catch((e) => notify(explain(e), true));
  }, [active, sudo]);
  useEffect(() => {
    if (externalProposal) {
      setId(externalProposal);
      setTab("proposals");
      clearExternal();
    }
  }, [externalProposal]);
  const open = (title: string, body: ReactNode) => setDialog({ title, body });
  const close = () => setDialog(null);
  const add = async (c: Reply) => {
    await addMany([c]);
    close();
  };
  const addMany = async (changes: Reply[], customTitle?: string) => {
    const fresh = await admin("status");
    if (fresh.epoch !== (epoch ?? status?.epoch ?? fresh.epoch))
      throw new Error(
        "構成が変更された。画面を更新して変更セットを確認し直す必要がある。",
      );
    if (!draft.length) {
      setDraftOpen(true);
      setEpoch(fresh.epoch);
      setTitle(customTitle || changeNames[changes[0]?.action] || "構成変更");
    }
    setStatus(fresh);
    setDraft((prev) => [...prev, ...changes]);
    notify("変更セットに追加した。");
  };
  const clearDraft = () => {
    setDraft([]);
    setEpoch(null);
    setTitle("");
  };
  const submit = async (direct: boolean) => {
    if (!title.trim()) throw new Error("タイトルを入力する必要がある。");
    if (direct && !confirm("変更セットをレビューなしに直接適用するか。"))
      return;
    const r = await admin(direct ? "apply_changes" : "propose", {
      changes: draft,
      title: title.trim(),
      expected_epoch: epoch,
    });
    clearDraft();
    close();
    await refresh();
    if (!direct) {
      setId(r);
      setTab("proposals");
    }
    notify(direct ? "変更セットを適用した。" : "変更セットを提案した。");
  };
  const openProposal = (v: string) => {
    setId(v);
    setTab("proposals");
  };
  const merge = async (
    op: string,
    args: Reply,
    done: (v: string) => Promise<void>,
  ) => {
    try {
      await done(await admin(op, args));
    } catch (e) {
      const paths = (e as Reply)?.detail?.conflicts;
      if (!Array.isArray(paths)) throw e;
      open(
        "統合の競合を解決",
        <Conflict
          paths={paths}
          apply={async (resolutions) => {
            await done(await admin(op, { ...args, resolutions }));
            close();
          }}
        />,
      );
    }
  };
  if (!status) return <Busy />;
  let s: Reply;
  try {
    s = draftStatus(status, draft);
  } catch (e) {
    s = status;
  }
  const definition = async (name: string) => {
    const queued = draft
      .filter((c) => c.action === "define" && c.manifest.name === name)
      .at(-1);
    const d = queued
      ? { manifest: queued.manifest, draft: true }
      : await admin("definition", { name });
    open(
      name + " の定義",
      <div className="form">
        <Action
          variant="solid"
          run={() =>
            open(
              name + " の定義を編集",
              <DefinitionEditor status={s} definition={d} add={add} />,
            )
          }
        >
          定義を編集
        </Action>
        <Manifest m={d.manifest} />
      </div>,
    );
  };
  const edit = (
    name: string,
    initial: Reply,
    fields: EditField[],
    make: (v: Reply) => Reply,
  ) =>
    open(
      name,
      <SimpleEditor
        fields={fields}
        initial={initial}
        save={(v) => add(make(v))}
      />,
    );
  const confirmChange = (name: string, message: string, c: Reply) =>
    open(
      name,
      <>
        <p>{message}</p>
        <Action variant="solid" run={() => add(c)}>
          変更セットに追加
        </Action>
      </>,
    );
  const privilege = (name: string, instance?: Reply) => {
    const allowed = Object.keys(privilegeNames).filter(
      (p) =>
        name === "root" ||
        p.startsWith("propose:") ||
        (!p.startsWith("approve:") && !["review", "inspect"].includes(p)),
    );
    open(
      name + " の権限",
      <PrivilegeEditor
        allowed={allowed}
        current={s.privileges[name] ?? []}
        instance={instance}
        save={(v, deny) =>
          add(
            instance
              ? { action: "instance_privilege", name, allow: v, deny }
              : { action: "privilege", name, privileges: v },
          )
        }
      />,
    );
  };
  const editSubtype = (type: string, name?: string) =>
    open(
      name ? `${type} / ${name} のサブタイプ定義` : "サブタイプを追加",
      <SubtypeEditor
        type={type}
        name={name}
        definition={name ? s.subtypes?.[type]?.[name] : undefined}
        parentSecurity={s.types[type].effective_security_models?.[0]?.security}
        existingNames={Object.keys(s.subtypes?.[type] ?? {})}
        add={add}
      />,
    );
  const subtypePrivilege = (type: string, name: string, definition: Reply) =>
    open(
      `${type} / ${name} のサブタイプ権限`,
      <PrivilegeEditor
        allowed={Object.keys(privilegeNames)}
        current={[]}
        instance={definition}
        canAllow={(p) =>
          !p.startsWith("approve:") && !["review", "inspect"].includes(p)
        }
        save={(allow, deny) =>
          add({ action: "subtype_privilege", type, name, allow, deny })
        }
      />,
    );
  const connection = (action: string, pair?: Reply | string[]) => {
    const individual = action.startsWith("instance_");
    const scoped = action === "access" || action === "instance_access";
    const names = Object.keys(s.types).sort();
    const choices = individual
      ? names.flatMap((type) => [
          { type },
          { type, subtype: null },
          ...Object.keys(s.subtypes?.[type] ?? {})
            .sort()
            .map((subtype) => ({ type, subtype })),
          ...Object.values<Reply>(s.containers)
            .filter((d) => d.type === type)
            .map((d) => ({ type, instance: d.instance })),
        ])
      : names;
    const options = (target: boolean) => [
      { value: "", label: "選択する" },
      ...choices
        .filter(
          (x) =>
            !target ||
            !action.endsWith("access") ||
            action.includes("message") ||
            s.types[typeof x === "string" ? x : x.type].kind === "service",
        )
        .map((x) => ({
          value: typeof x === "string" ? x : selectorKey(x),
          label: typeof x === "string" ? x : selectorLabel(x),
        })),
    ];
    const p = pair as Reply;
    edit(
      changeNames[action],
      {
        from: individual
          ? p
            ? selectorKey(p.from)
            : ""
          : ((pair as string[] | undefined)?.[0] ?? ""),
        to: individual
          ? p
            ? selectorKey(p.to)
            : ""
          : ((pair as string[] | undefined)?.[1] ?? ""),
        scope: scoped ? (individual ? p?.scope : p?.[2]) ?? ["basic"] : [],
        allow: individual
          ? p
            ? p.allow
              ? "allow"
              : "deny"
            : "allow"
          : pair
            ? "revoke"
            : "allow",
      },
      [
        { key: "from", label: "送信元", options: options(false) },
        { key: "to", label: "宛先", options: options(true) },
        ...(scoped ? [{
          key: "scope", label: "スコープ",
          scopeOptions: (v: Reply) => v.to ? (s.types[individual ? JSON.parse(v.to).type : v.to]?.scopes ?? ["basic"]) : [],
        }] : []),
        {
          key: "allow",
          label: "操作",
          options: individual
            ? [
                { value: "allow", label: "許可" },
                { value: "deny", label: "禁止" },
                { value: "inherit", label: "指定を撤回" },
              ]
            : [
                { value: "allow", label: "許可" },
                { value: "revoke", label: "撤回" },
              ],
        },
      ],
      (v) => {
        if (!v.from || !v.to) throw new Error("送信元と宛先を指定する。");
        const from = individual ? JSON.parse(v.from) : v.from,
          to = individual ? JSON.parse(v.to) : v.to;
        if (
          individual &&
          !from.instance &&
          !to.instance &&
          !Object.hasOwn(from, "subtype") &&
          !Object.hasOwn(to, "subtype")
        )
          throw new Error(
            "少なくとも一方でサブタイプ、直接所属、または個別インスタンスを指定する。",
          );
        if (scoped && !v.scope.length) throw new Error("スコープを選択する。");
        return {
          action,
          from,
          to,
          allow: v.allow === "inherit" ? null : v.allow === "allow",
          ...(scoped ? {scope: v.scope} : {}),
        };
      },
    );
  };
  const rollback = async (name: string) => {
    const r = await admin("task_history", { name });
    open(
      name + " · 構成履歴",
      <div className="form">
        <p>承認済みのタスク構成を復元する。専用データは保持する。</p>
        {r.revisions.map((rev: Reply) => (
          <div className="spread" key={rev.epoch}>
            <span>
              epoch {rev.epoch} · {localTime(rev.at)}
            </span>
            <Action
              run={async () => {
                const result = await admin("task_revision", {
                  name,
                  revision: rev.epoch,
                });
                open(
                  name + " · epoch " + rev.epoch + " の復元",
                  <>
                    <div className="field-grid">
                      <div>
                        <h3>現在</h3>
                        <Manifest m={result.current.manifest} />
                        <Raw value={result.current} />
                      </div>
                      <div>
                        <h3>復元先</h3>
                        <Manifest m={result.snapshot.manifest} />
                        <Raw value={result.snapshot} />
                      </div>
                    </div>
                    <Action
                      tone="danger"
                      run={async () => {
                        if (confirm("このタスク構成を復元するか。")) {
                          await admin("rollback_task", {
                            name,
                            revision: rev.epoch,
                            expected_epoch: result.current_epoch,
                          });
                          await refresh();
                          close();
                        }
                      }}
                    >
                      この構成に復元
                    </Action>
                  </>,
                );
              }}
            >
              確認
            </Action>
          </div>
        ))}
        {!r.revisions.length && <Empty>復元可能な履歴がない。</Empty>}
      </div>,
    );
  };
  const tasks = Object.keys(s.containers)
    .filter((n) => s.containers[n].kind === "task")
    .sort();
  return (
    <div className="admin-page">
      {!sudo && (
        <Notice>
          構成変更には管理権限が必要である。{" "}
          <Action run={elevate}>管理権限を有効化</Action>
        </Notice>
      )}
      <div className="spread admin-nav">
        <Tabs
          items={tabs}
          active={tab}
          select={(v) => {
            setTab(v);
            setId("");
          }}
        />
        <div className="actions">
          <Refresh run={refresh} />
          {draft.length > 0 && (
            <Action
              variant="solid"
              run={() => setDraftOpen((v) => !v)}
            >
              変更セット ({draft.length})
            </Action>
          )}
        </div>
      </div>
      {draft.length > 0 && draftOpen && (
        <DraftBar
          changes={draft}
          title={title}
          setTitle={setTitle}
          remove={(i) => {
            if (draft.length === 1) clearDraft();
            else setDraft((x) => x.filter((_, j) => i !== j));
          }}
          submit={submit}
          clear={clearDraft}
        />
      )}
      {tab === "containers" && (
        <Panel
          title="コンテナ"
          actions={
            <Action
              variant="solid"
              run={() =>
                open(
                  "コンテナを追加",
                  <DefinitionEditor status={s} add={add} />,
                )
              }
            >
              <Plus size={16} />
              コンテナを追加
            </Action>
          }
        >
          <div className="container-grid">
            {Object.entries<Reply>(s.types)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([name, d]) => {
                const instances = Object.entries<Reply>(s.containers).filter(
                  ([, i]) => i.type === name,
                );
                const filter = instanceFilters[name] ?? "all";
                const shown =
                  filter === "all"
                    ? instances
                    : instances.filter(([key]) => s.runtime?.[key] === filter);
                return (
                <article className="container-card" key={name}>
                  <div className="spread">
                    <button
                      className="entity-link"
                      onClick={() =>
                        void definition(name).catch((e) =>
                          notify(explain(e), true),
                        )
                      }
                    >
                      <BoxIcon size={19} />
                      <strong>{name}</strong>
                    </button>
                    <Status
                      tone={
                        d.build_status === "build_failed"
                          ? "danger"
                          : d.build_status === "building"
                            ? "info"
                            : "neutral"
                      }
                    >
                      {runtimeLabel(d.build_status)}
                    </Status>
                  </div>
                  <small>
                    {kindLabel(d.kind)} · {d.runtime}
                    {d.draft ? " · 下書き" : ""}
                  </small>
                  {d.build_result?.error && (
                    <Notice error>{d.build_result.error}</Notice>
                  )}
                  <div className="chips">
                    {(s.privileges[name] ?? []).length > 0 && (
                      <button onClick={() => privilege(name)}>
                        {s.privileges[name].length} 権限
                      </button>
                    )}
                    {d.instantiable && <span>インスタンス化</span>}
                    {(s.access ?? [])
                      .filter((p: [string, string, string[]?]) => p[0] === name)
                      .map((p: [string, string, string[]?]) => (
                        <button
                          key={p[1]}
                          onClick={() => {
                            setTab("connections");
                          }}
                        >
                          {p[1]} <small>{(p[2] ?? ["basic"]).join(", ")}</small> <ArrowRight size={12} />
                        </button>
                      ))}
                  </div>
                  <div className="instances">
                    {Object.entries<Reply>(s.subtypes?.[name] ?? {})
                      .sort(([a], [b]) => a.localeCompare(b))
                      .map(([subtype, definition]) => {
                        const inUse = Object.values<Reply>(s.containers).some(
                          (i) => i.type === name && i.subtype === subtype,
                        );
                        return (
                          <div
                            className="instance-row"
                            key={`subtype:${subtype}`}
                          >
                            <div>
                              <strong>{subtype}</strong>
                              <small>
                                サブタイプ
                                {(definition.allow_privileges ?? []).length >
                                  0 &&
                                  ` · 許可 ${definition.allow_privileges.length}`}
                                {(definition.deny_privileges ?? []).length > 0 &&
                                  ` · 禁止 ${definition.deny_privileges.length}`}
                                {definition.draft ? " · 下書き" : ""}
                              </small>
                            </div>
                            <div className="actions">
                              <Action run={() => editSubtype(name, subtype)}>
                                サブタイプ定義
                              </Action>
                              <Action
                                run={() =>
                                  subtypePrivilege(name, subtype, definition)
                                }
                              >
                                サブタイプ権限
                              </Action>
                              <Action
                                disabled={inUse}
                                run={() =>
                                  confirmChange(
                                    `${name} / ${subtype} の削除`,
                                    "サブタイプ定義と、このサブタイプを指定する接続・メッセージルールを削除する。",
                                    {
                                      action: "destroy_subtype",
                                      type: name,
                                      name: subtype,
                                    },
                                  )
                                }
                              >
                                サブタイプを削除
                              </Action>
                            </div>
                          </div>
                        );
                      })}
                    <details className="instance-list">
                      <summary>インスタンス ({instances.length})</summary>
                      <Group
                        attached
                        className="instance-filter"
                        role="group"
                        aria-label="インスタンスの状態"
                      >
                        {(
                          [
                            ["running", "稼働中"],
                            ["stopped", "停止中"],
                            ["all", "全て"],
                          ] as const
                        ).map(([value, label]) => (
                          <Action
                            key={value}
                            aria-pressed={filter === value}
                            variant={filter === value ? "solid" : "outline"}
                            run={() =>
                              setInstanceFilters((f) => ({
                                ...f,
                                [name]: value,
                              }))
                            }
                          >
                            {label}
                          </Action>
                        ))}
                      </Group>
                      {shown.map(([key, i]) => (
                        <div className="instance-row" key={key}>
                          <div>
                            <strong>{i.title || i.instance}</strong>{i.title && <small>{i.instance}</small>}
                            <small>{i.subtype ? `サブタイプ: ${i.subtype}` : "直接所属"}</small>
                            {Object.entries(i.workspace_allocation ?? {}).map(([path,mode])=><small key={path}>/shared/{path} · {String(mode)}</small>)}
                            <small>
                              {i.running ? "起動設定" : "停止設定"} ·{" "}
                              {runtimeLabel(s.runtime?.[key])}
                              {i.sleeping && (
                                <span
                                  className="sleep-indicator"
                                  role="img"
                                  aria-label="休眠中"
                                  title="休眠中"
                                >
                                  <Moon size={13} aria-hidden="true" />
                                </span>
                              )}
                            </small>
                          </div>
                          {key !== "root" && (
                            <div className="actions">
                              <Action
                                variant="ghost"
                                title={i.running ? "停止" : "起動"}
                                run={() =>
                                  confirmChange(
                                    key + " の起動状態",
                                    i.running ? "停止する。" : "起動する。",
                                    {
                                      action: "state",
                                      name: key,
                                      running: !i.running,
                                    },
                                  )
                                }
                              >
                                {i.running ? (
                                  <Square size={15} />
                                ) : (
                                  <Play size={15} />
                                )}
                              </Action>
                              <Action
                                variant="ghost"
                                title="個別権限"
                                run={() => privilege(key, i)}
                              >
                                <Settings2 size={15} />
                              </Action>
                              {d.instantiable && (
                                <Action
                                  variant="ghost"
                                  tone="danger"
                                  title="削除"
                                  run={() =>
                                    confirmChange(
                                      key + " を削除",
                                      "インスタンスと専用 /data を削除する。",
                                      { action: "destroy_instance", name: key },
                                    )
                                  }
                                >
                                  <Trash2 size={15} />
                                </Action>
                              )}
                            </div>
                          )}
                        </div>
                      ))}
                      {shown.length === 0 && (
                        <Empty>該当するインスタンスはない。</Empty>
                      )}
                    </details>
                  </div>
                  <div className="actions">
                    <Action run={() => definition(name)}>定義</Action>
                    <Action run={() => privilege(name)}>権限</Action>
                    <Action run={() => editSubtype(name)}>サブタイプを追加</Action>
                    {d.instantiable && (
                      <Action
                        run={() =>
                          open(name + " のインスタンスを生成", <InstanceEditor name={name} allowed={d.workspace_allocatable ?? {}} subtypes={s.subtypes?.[name] ?? {}} add={add}/>)
                        }
                      >
                        生成
                      </Action>
                    )}
                    {d.has_build && (
                      <Action
                        run={() =>
                          confirmChange(
                            name + " のビルド",
                            "承認済み定義から再ビルドする。",
                            { action: "build", name },
                          )
                        }
                      >
                        再ビルド
                      </Action>
                    )}
                    {d.kind === "task" &&
                      name !== "root" &&
                      status.types[name] && (
                        <Action run={() => rollback(name)}>復元履歴</Action>
                      )}
                  </div>
                </article>
                );
              })}
          </div>
        </Panel>
      )}
      {tab === "connections" && (
        <>
          <div className="two-column">
            {(
              [
                ["access", s.access],
                ["message_access", s.messages],
                ["instance_access", s.instance_access],
                ["instance_message_access", s.instance_messages],
              ] as [string, Reply[]][]
            ).map(([action, entries]) => (
              <Panel
                key={action}
                title={changeNames[action]}
                actions={
                  <Action run={() => connection(action)}>
                    <Plus size={14} />
                    追加
                  </Action>
                }
              >
                {!entries?.length && <Empty>指定なし</Empty>}
                {(entries ?? []).map((pair, i) => (
                  <div className="edge" key={i}>
                    <strong>
                      {action.startsWith("instance")
                        ? selectorLabel(pair.from)
                        : pair[0]}
                    </strong>
                    <ArrowRight size={16} />
                    <strong>
                      {action.startsWith("instance")
                        ? selectorLabel(pair.to)
                        : pair[1]}
                    </strong>
                    {(action === "access" || action === "instance_access") && (
                      <small>{((action === "access" ? pair[2] : pair.scope) ?? ["basic"]).join(", ")}</small>
                    )}
                    {action.startsWith("instance") && (
                      <Status tone={pair.allow ? "success" : "danger"}>
                        {pair.allow ? "許可" : "禁止"}
                      </Status>
                    )}
                    <Action
                      variant="ghost"
                      run={() => connection(action, pair)}
                    >
                      変更
                    </Action>
                  </div>
                ))}
              </Panel>
            ))}
          </div>
          <Panel
            title="スケジューラー"
            actions={
              <Action
                run={() =>
                  open(
                    "スケジューラー",
                    <Schedule
                      current={s.scheduler}
                      tasks={tasks}
                      save={(settings) =>
                        add({ action: "scheduler", settings })
                      }
                    />,
                  )
                }
              >
                編集
              </Action>
            }
          >
            {s.scheduler ? (
              <div className="edge">
                {s.scheduler.decider} · {s.scheduler.minutes} 分ごと{" "}
                <ArrowRight size={16} />
                {s.scheduler.targets.join(", ")}
              </div>
            ) : (
              <Empty>無効</Empty>
            )}
          </Panel>
          <Panel
            title="構成変更フック"
            actions={
              <Action
                run={() =>
                  open(
                    "構成変更フック",
                    <ChoiceList
                      options={tasks}
                      initial={s.hooks ?? []}
                      save={(targets) => add({ action: "hooks", targets })}
                    />,
                  )
                }
              >
                編集
              </Action>
            }
          >
            <div className="chips">
              {(s.hooks ?? []).map((h: string) => (
                <span key={h}>{h}</span>
              ))}
            </div>
          </Panel>
          {Object.keys(s.retired ?? {}).length > 0 && (
            <Notice>
              {Object.values<Reply>(s.retired)
                .map((r) => address(r.type, r.instance))
                .join(", ")}{" "}
              の削除処理中
            </Notice>
          )}
        </>
      )}
      {tab === "proposals" &&
        (id ? (
          <Proposal
            key={id}
            id={id}
            close={() => setId("")}
            reload={refresh}
            draft={draft}
            epoch={epoch}
            title={title}
            clearDraft={clearDraft}
            merge={merge}
          />
        ) : (
          <Panel title="構成変更の提案">
            <div className="proposal-list">
              {proposals.map((p) => (
                <article className="proposal-row" key={p.id}>
                  <GitPullRequest size={20} />
                  <div className="grow">
                    <button
                      className="entity-link"
                      onClick={() => openProposal(p.id)}
                    >
                      {p.title || p.id}
                    </button>
                    <small>
                      {p.actor} · {localTime(p.created)}
                    </small>
                  </div>
                  <Status
                    tone={
                      p.status === "approved"
                        ? "success"
                        : p.status === "pending"
                          ? "info"
                          : "neutral"
                    }
                  >
                    {proposalStates[p.status] ?? p.status}
                  </Status>
                  <Action
                    tone={p.status === "pending" ? "primary" : "neutral"}
                    run={() => openProposal(p.id)}
                  >
                    {p.status === "pending" ? "承認・レビュー" : "詳細"}
                  </Action>
                </article>
              ))}
              {!proposals.length && <Empty>提案はまだない。</Empty>}
            </div>
          </Panel>
        ))}
      {tab === "secrets" && <Secrets status={status} />}
      {tab === "remotes" && (
        <Remotes
          head={status.head}
          merge={merge}
          openProposal={openProposal}
          proposeRemoteMerge={proposeRemoteMerge}
        />
      )}
      {tab === "audit" && <Audit openProposal={openProposal} />}
      {tab === "advanced" && (
        <Panel title="詳細操作">
          <div className="form">
            <Raw value={s} />
            <Field label="変更要求（JSON）">
              <Area
                rows={8}
                value={json}
                onChange={(e) => setJSON(e.target.value)}
              />
            </Field>
            <Action
              run={async () => {
                const d = JSON.parse(json);
                await addMany(
                  Array.isArray(d) ? d : (d.changes ?? [d]),
                  d.title,
                );
                setJSON("");
              }}
            >
              変更セットに追加
            </Action>
          </div>
        </Panel>
      )}
      {dialog && (
        <Modal title={dialog.title} close={close} wide>
          {dialog.body}
        </Modal>
      )}
    </div>
  );
}
type EditField = {
  key: string;
  label: string;
  options?: { value: string; label: string }[];
  scopeOptions?: (v: Reply) => string[];
};
function SimpleEditor({
  fields,
  initial,
  save,
}: {
  fields: EditField[];
  initial: Reply;
  save: (v: Reply) => Promise<void>;
}) {
  const [v, setV] = useState(initial);
  return (
    <div className="form">
      {fields.map((f) => (
        <Field key={f.key} label={f.label}>
          {f.scopeOptions ? (
            <div className="check-grid">
              {f.scopeOptions(v).map(scope => (
                <Check key={scope} checked={v.scope.includes(scope)} onChange={checked =>
                  setV({...v, scope: checked ? [...v.scope, scope] : v.scope.filter((x:string) => x !== scope)})}>{scope}</Check>
              ))}
              {!v.to && <small>先に宛先を選択する。</small>}
            </div>
          ) : f.options ? (
            <Select
              value={v[f.key]}
              options={f.options}
              onChange={(x) => {
                const next = {...v, [f.key]: x};
                const scopes = fields.find(field => field.scopeOptions)?.scopeOptions;
                if (f.key === "to" && scopes) next.scope = scopes(next).includes("basic") ? ["basic"] : [];
                setV(next);
              }}
            />
          ) : (
            <TextInput
              value={v[f.key]}
              onChange={(e) => setV({ ...v, [f.key]: e.target.value })}
            />
          )}
        </Field>
      ))}
      <Action variant="solid" run={() => save(v)}>
        変更セットに追加
      </Action>
    </div>
  );
}
function ChoiceList({
  options,
  initial,
  save,
}: {
  options: string[];
  initial: string[];
  save: (v: string[]) => Promise<void>;
}) {
  const [selected, setSelected] = useState(initial);
  return (
    <>
      {options.map((x) => (
        <Check
          key={x}
          checked={selected.includes(x)}
          onChange={(v) =>
            setSelected((p) => (v ? [...p, x] : p.filter((y) => y !== x)))
          }
        >
          {x}
        </Check>
      ))}
      <Action variant="solid" run={() => save(selected)}>
        変更セットに追加
      </Action>
    </>
  );
}
function PrivilegeEditor({
  allowed,
  current,
  instance,
  canAllow = () => true,
  save,
}: {
  allowed: string[];
  current: string[];
  instance?: Reply;
  canAllow?: (p: string) => boolean;
  save: (a: string[], d: string[]) => Promise<void>;
}) {
  const [values, setValues] = useState<Record<string, string>>(
    Object.fromEntries(
      allowed.map((p) => [
        p,
        instance
          ? instance.deny_privileges?.includes(p)
            ? "deny"
            : instance.allow_privileges?.includes(p)
              ? "allow"
              : "inherit"
          : current.includes(p)
            ? "allow"
            : "inherit",
      ]),
    ),
  );
  return (
    <div className="form">
      {allowed.map((p) =>
        instance ? (
          <Field key={p} label={privilegeLabel(p)}>
            <Select
              value={values[p]}
              options={[
                { value: "inherit", label: "継承" },
                ...(canAllow(p) ? [{ value: "allow", label: "許可" }] : []),
                { value: "deny", label: "禁止" },
              ]}
              onChange={(v) => setValues({ ...values, [p]: v })}
            />
          </Field>
        ) : (
          <Check
            key={p}
            checked={values[p] === "allow"}
            onChange={(v) =>
              setValues({ ...values, [p]: v ? "allow" : "inherit" })
            }
          >
            {privilegeLabel(p)}
          </Check>
        ),
      )}
      <Action
        variant="solid"
        run={() =>
          save(
            allowed.filter((p) => values[p] === "allow"),
            allowed.filter((p) => values[p] === "deny"),
          )
        }
      >
        変更セットに追加
      </Action>
    </div>
  );
}
function Schedule({
  current,
  tasks,
  save,
}: {
  current: Reply | null;
  tasks: string[];
  save: (v: Reply | null) => Promise<void>;
}) {
  const [enabled, setEnabled] = useState(!!current),
    [decider, setDecider] = useState(current?.decider ?? ""),
    [minutes, setMinutes] = useState(current?.minutes ?? 5),
    [targets, setTargets] = useState<string[]>(current?.targets ?? []);
  return (
    <div className="form">
      <Check checked={enabled} onChange={setEnabled}>
        有効
      </Check>
      {enabled && (
        <>
          <Field label="判断タスク">
            <Select
              value={decider}
              options={["", ...tasks]}
              onChange={setDecider}
            />
          </Field>
          <Field label="実行間隔（分）">
            <TextInput
              type="number"
              min={1}
              value={minutes}
              onChange={(e) => setMinutes(Number(e.target.value))}
            />
          </Field>
          {tasks.map((t) => (
            <Check
              key={t}
              checked={targets.includes(t)}
              onChange={(v) =>
                setTargets((p) => (v ? [...p, t] : p.filter((x) => x !== t)))
              }
            >
              {t}
            </Check>
          ))}
        </>
      )}
      <Action
        variant="solid"
        run={() => {
          if (
            enabled &&
            (!decider ||
              !targets.length ||
              !Number.isInteger(minutes) ||
              minutes < 1)
          )
            throw new Error("判断タスク、対象、実行間隔を指定する。");
          return save(enabled ? { decider, minutes, targets } : null);
        }}
      >
        変更セットに追加
      </Action>
    </div>
  );
}
function Conflict({
  paths,
  apply,
}: {
  paths: string[];
  apply: (v: Reply) => Promise<void>;
}) {
  const [v, setV] = useState<Reply>({});
  return (
    <div className="form">
      {paths.map((p) => (
        <Field key={p} label={p}>
          <Select
            value={v[p] ?? ""}
            options={[
              { value: "", label: "選択する" },
              { value: "local", label: "現在の構成" },
              { value: "remote", label: "配信・提案" },
            ]}
            onChange={(x) => setV({ ...v, [p]: x })}
          />
        </Field>
      ))}
      <Action disabled={paths.some((p) => !v[p])} run={() => apply(v)}>
        統合候補を作成
      </Action>
    </div>
  );
}
function DraftBar({
  changes,
  title,
  setTitle,
  remove,
  submit,
  clear,
}: DraftProps) {
  return (
    <details className="draft-bar" open>
      <summary>変更セット · {changes.length} 件</summary>
      <DraftView
        changes={changes}
        title={title}
        setTitle={setTitle}
        remove={remove}
        submit={submit}
        clear={clear}
      />
    </details>
  );
}
type DraftProps = {
  changes: Reply[];
  title: string;
  setTitle: (v: string) => void;
  remove: (i: number) => void;
  submit: (direct: boolean) => Promise<void>;
  clear: () => void;
};
function DraftView({
  changes,
  title,
  setTitle,
  remove,
  submit,
  clear,
}: DraftProps) {
  return (
    <div className="form">
      <Field label="タイトル">
        <TextInput value={title} onChange={(e) => setTitle(e.target.value)} />
      </Field>
      {changes.map((c, i) => (
        <details key={i}>
          <summary>
            {changeNames[c.action]} ·{" "}
            {c.name ?? c.manifest?.name ?? c.type ?? ""}
          </summary>
          <Change c={c} />
          <Action tone="danger" run={() => remove(i)}>
            この変更を除く
          </Action>
        </details>
      ))}
      <div className="actions">
        <Action variant="solid" run={() => submit(false)}>
          提案を登録
        </Action>
        <Action run={() => submit(true)}>直接適用</Action>
        <Action tone="danger" variant="ghost" run={clear}>
          クリア
        </Action>
      </div>
    </div>
  );
}

function InstanceEditor({name,allowed: parentAllowed,subtypes,add}:{name:string;allowed:Reply;subtypes:Reply;add:(c:Reply)=>Promise<void>}) {
  const [subtype,setSubtype]=useState("");
  const allowed=(subtype?subtypes[subtype].workspace_allocatable:undefined)??parentAllowed;
  const [instance,setInstance]=useState(""),[title,setTitle]=useState(""),[mounts,setMounts]=useState<{root:string;sub:string;mode:string}[]>([]);
  const roots=Object.keys(allowed);
  const submit=async()=>{
    const workspace:Reply=Object.create(null);
    for(const r of mounts){
      const path=[r.root,r.sub].filter(Boolean).join("/");
      if(Object.hasOwn(workspace,path))throw new Error("割り当て先が重複している。");
      workspace[path]=r.mode;
    }
    await add({action:"instantiate",type:name,instance,...(subtype?{subtype}:{}),...(title.trim()?{title:title.trim()}:{}),...(mounts.length?{workspace}:{})});
  };
  return <div className="form">
    <Field label="論理インスタンス名"><TextInput value={instance} onChange={e=>setInstance(e.target.value)}/></Field>
    {Object.keys(subtypes).length>0&&<Field label="所属"><Select value={subtype} options={[{value:"",label:"直接所属"},...Object.keys(subtypes).sort().map(value=>({value,label:value}))]} onChange={value=>{setSubtype(value);setMounts([])}}/></Field>}
    <Field label="表示タイトル"><TextInput value={title} onChange={e=>setTitle(e.target.value)}/></Field>
    {roots.length>0&&<Action run={()=>setMounts([...mounts,{root:roots[0],sub:"",mode:"ro"}])}>領域を割り当てる</Action>}
    {mounts.map((r,i)=><div className="field-grid" key={i}>
      <Field label="承認済み親領域"><Select value={r.root} options={roots.map(x=>({value:x,label:"/shared"+(x?"/"+x:"")}))} onChange={root=>setMounts(mounts.map((m,j)=>i===j?{...m,root,mode:"ro"}:m))}/></Field>
      <Field label="サブディレクトリ"><TextInput value={r.sub} onChange={e=>setMounts(mounts.map((m,j)=>i===j?{...m,sub:e.target.value}:m))}/></Field>
      <Field label="許可"><Select value={r.mode} options={allowed[r.root]==="rw"?["ro","rw"]:["ro"]} onChange={mode=>setMounts(mounts.map((m,j)=>i===j?{...m,mode}:m))}/></Field>
      <Action run={()=>setMounts(mounts.filter((_,j)=>j!==i))}>削除</Action>
    </div>)}
    <Action variant="solid" disabled={!/^[a-z][a-z0-9-]*$/.test(instance)} run={submit}>変更セットに追加</Action>
  </div>
}

function SubtypeEditor({ type, name, definition, parentSecurity, existingNames, add }: {
  type: string;
  name?: string;
  definition?: Reply;
  parentSecurity?: string;
  existingNames: string[];
  add: (c: Reply) => Promise<void>;
}) {
  const [subtype, setSubtype] = useState(name ?? "");
  const [security, setSecurity] = useState<string>(definition?.security ?? "");
  const [restrict, setRestrict] = useState(definition?.workspace_allocatable !== undefined);
  const [mounts, setMounts] = useState<[string, string][]>(Object.entries(definition?.workspace_allocatable ?? {}));
  const save = async () => {
    if (name === undefined && existingNames.includes(subtype))
      throw new Error("同名のサブタイプがある。既存の定義を編集する。");
    const workspace = Object.fromEntries(mounts);
    if (restrict && Object.keys(workspace).length !== mounts.length)
      throw new Error("共有領域のパスが重複している。");
    await add({
      action: "define_subtype",
      type,
      name: subtype,
      security,
      ...(restrict ? { workspace_allocatable: workspace } : {}),
    });
  };
  return (
    <div className="form">
      <Field label="サブタイプ名">
        <TextInput value={subtype} readOnly={name !== undefined} onChange={(e) => setSubtype(e.target.value)} />
      </Field>
      {parentSecurity && (
        <details>
          <summary>親のセキュリティモデル</summary>
          <pre>{parentSecurity}</pre>
        </details>
      )}
      <Field label="追加セキュリティモデル">
        <Area rows={8} value={security} onChange={(e) => setSecurity(e.target.value)} />
      </Field>
      <Check checked={restrict} onChange={setRestrict}>
        動的に割り当て可能な共有領域を絞り込む
      </Check>
      {restrict && (
        <>
          <small>未指定のパスは許可しない。パスを一つも追加しない場合は、動的割り当てを許可しない。</small>
          {mounts.map(([path, mode], i) => (
            <div className="field-grid" key={i}>
              <Field label="共有領域の相対パス">
                <TextInput value={path} onChange={(e) => setMounts(mounts.map((m, j) => j === i ? [e.target.value, mode] : m))} />
              </Field>
              <Field label="許可">
                <Select value={mode} options={["ro", "rw"]} onChange={(v) => setMounts(mounts.map((m, j) => j === i ? [path, v] : m))} />
              </Field>
              <Action run={() => setMounts(mounts.filter((_, j) => j !== i))}>削除</Action>
            </div>
          ))}
          <Action run={() => setMounts([...mounts, ["", "ro"]])}>共有領域を追加</Action>
        </>
      )}
      <Action
        variant="solid"
        disabled={!/^[a-z][a-z0-9-]*$/.test(subtype) || !security.trim()}
        run={save}
      >
        変更セットに追加
      </Action>
    </div>
  );
}

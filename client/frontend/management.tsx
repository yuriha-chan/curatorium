import { useEffect, useState } from "react";
import { KeyRound, GitBranch, FileText, Plus, Trash2 } from "lucide-react";
import { admin, explain, localTime, type Reply } from "./api";
import {
  Action,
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
  TextInput,
  useUI,
} from "./ui";
import { selectorLabel } from "./config";
export function Secrets({ status }: { status: Reply }) {
  const { notify } = useUI();
  const [items, setItems] = useState<Reply[]>([]),
    [edit, setEdit] = useState<Reply | null>(null),
    [loaded, setLoaded] = useState(false);
  const reload = async () => {
    setItems(await admin("secret_list"));
    setLoaded(true);
  };
  useEffect(() => {
    void reload().catch((e) => notify(explain(e), true));
  }, []);
  return (
    <Panel
      title="シークレット管理"
      actions={
        <>
          <Refresh run={reload} />
          <Action variant="solid" run={() => setEdit({})}>
            <Plus size={16} />
            新規登録
          </Action>
        </>
      }
    >
      <p className="muted">値はシークレットサービス内に保存される。</p>
      {!loaded ? (
        <Busy />
      ) : (
        items.map((item) => (
          <div className="secret-row" key={item.name}>
            <KeyRound size={20} />
            <div className="grow">
              <strong>{item.name}</strong>
              <div className="chips">
                {item.consumers.map((c: Reply, i: number) => (
                  <span key={i}>{selectorLabel(c)}</span>
                ))}
              </div>
            </div>
            <Action run={() => setEdit(item)}>編集</Action>
            <Action
              tone="danger"
              variant="ghost"
              title="削除"
              run={async () => {
                if (confirm(item.name + " を削除するか。")) {
                  await admin("secret_delete", { name: item.name });
                  await reload();
                }
              }}
            >
              <Trash2 size={16} />
            </Action>
          </div>
        ))
      )}
      {loaded && !items.length && <Empty>シークレットはない。</Empty>}
      {edit && (
        <Modal
          title={edit.name ? edit.name + " の編集" : "シークレットを登録"}
          close={() => setEdit(null)}
        >
          <SecretEditor
            status={status}
            item={edit}
            done={async () => {
              setEdit(null);
              await reload();
            }}
          />
        </Modal>
      )}
    </Panel>
  );
}
function SecretEditor({
  status,
  item,
  done,
}: {
  status: Reply;
  item: Reply;
  done: () => Promise<void>;
}) {
  const [name, setName] = useState(item.name ?? ""),
    [value, setValue] = useState(""),
    [consumers, setConsumers] = useState<Reply[]>(item.consumers ?? []);
  const options = [
    ...Object.keys(status.types).map((type) => ({ type })),
    ...Object.values<Reply>(status.containers).map((d) => ({
      type: d.type,
      instance: d.instance,
    })),
  ];
  const eq = (a: Reply, b: Reply) =>
    a.type === b.type && a.instance === b.instance;
  return (
    <div className="form">
      <Field label="名前">
        <TextInput
          value={name}
          disabled={!!item.name}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field label={item.name ? "値（空欄は変更しない）" : "値"}>
        <TextInput
          type="password"
          autoComplete="new-password"
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
      </Field>
      <h3>利用主体</h3>
      {options.map((c: Reply) => (
        <Check
          key={JSON.stringify(c)}
          checked={consumers.some((x) => eq(x, c))}
          onChange={(v) =>
            setConsumers((prev) =>
              v ? [...prev, c] : prev.filter((x) => !eq(x, c)),
            )
          }
        >
          {selectorLabel(c)}
        </Check>
      ))}
      <Action
        variant="solid"
        disabled={!name || (!item.name && !value)}
        run={async () => {
          try {
            await admin(
              item.name && !value ? "secret_consumers" : "secret_set",
              item.name && !value
                ? { name, consumers }
                : { name, value, consumers },
            );
            await done();
          } finally {
            setValue("");
          }
        }}
      >
        保存
      </Action>
    </div>
  );
}
export function Remotes({
  head,
  merge,
  openProposal,
  proposeRemoteMerge,
}: {
  head: string;
  merge: (
    op: string,
    args: Reply,
    done: (v: string) => Promise<void>,
  ) => Promise<void>;
  openProposal: (id: string) => void;
  proposeRemoteMerge: (name: string, commit: string) => Promise<void>;
}) {
  const { notify } = useUI();
  const [items, setItems] = useState<Reply[]>([]),
    [add, setAdd] = useState(false),
    [fileList, setFileList] = useState<Reply | null>(null);
  const reload = async () => setItems(await admin("remotes"));
  useEffect(() => {
    void reload().catch((e) => notify(explain(e), true));
  }, []);
  return (
    <Panel
      title="配信リポジトリ"
      actions={
        <>
          <Refresh run={reload} />
          <Action variant="solid" run={() => setAdd(true)}>
            <Plus size={16} />
            登録
          </Action>
        </>
      }
    >
      <div className="spread">
        <span>承認済みコミット</span>
        <code>{head}</code>
      </div>
      {items.map((r) => (
        <div className="remote-row" key={r.name}>
          <div className="spread">
            <div>
              <strong>
                <GitBranch size={16} /> {r.name}
              </strong>
              <small>{r.url}</small>
            </div>
            <Status tone={r.commit ? "success" : "neutral"}>
              {r.commit ? r.commit.slice(0, 12) : "未取得"}
            </Status>
          </div>
          <small>{r.ref}</small>
          <div className="actions">
            <Action
              run={async () => {
                await admin("remote_fetch", { name: r.name });
                await reload();
              }}
            >
              取得・更新
            </Action>
            {r.commit && (
              <>
                <Action
                  run={() =>
                    merge("remote_propose", { name: r.name }, async (id) =>
                      openProposal(id),
                    )
                  }
                >
                  統合を提案
                </Action>
                <Action
                  run={async () =>
                    setFileList({
                      name: r.name,
                      files: await admin("remote_files", {
                        name: r.name,
                        path: null,
                      }),
                    })
                  }
                >
                  配信ファイル
                </Action>
                <Action run={() => proposeRemoteMerge(r.name, r.commit)}>
                  エージェントで統合を提案
                </Action>
              </>
            )}
            <Action
              tone="danger"
              run={async () => {
                if (confirm(r.name + " の登録を解除するか。")) {
                  await admin("remote_remove", { name: r.name });
                  await reload();
                }
              }}
            >
              登録解除
            </Action>
          </div>
        </div>
      ))}
      {!items.length && <Empty>配信リポジトリはない。</Empty>}
      {add && (
        <Modal title="配信リポジトリを登録" close={() => setAdd(false)}>
          <RemoteEditor
            done={async () => {
              setAdd(false);
              await reload();
            }}
          />
        </Modal>
      )}
      {fileList && (
        <Modal
          title={fileList.name + " · 配信ファイル"}
          close={() => setFileList(null)}
          wide
        >
          <RemoteFiles r={fileList} />
        </Modal>
      )}
    </Panel>
  );
}
function RemoteEditor({ done }: { done: () => Promise<void> }) {
  const [name, setName] = useState(""),
    [url, setURL] = useState(""),
    [ref, setRef] = useState("refs/heads/main");
  return (
    <div className="form">
      <Field label="登録名">
        <TextInput value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <Field label="HTTPS リポジトリ URL">
        <TextInput value={url} onChange={(e) => setURL(e.target.value)} />
      </Field>
      <Field label="ブランチ参照">
        <TextInput value={ref} onChange={(e) => setRef(e.target.value)} />
      </Field>
      <Action
        variant="solid"
        disabled={!name || !url || !ref}
        run={async () => {
          await admin("remote_register", { name, url, ref });
          await done();
        }}
      >
        登録
      </Action>
    </div>
  );
}
function RemoteFiles({ r }: { r: Reply }) {
  const [path, setPath] = useState(""),
    [content, setContent] = useState("");
  const { notify } = useUI();
  return (
    <div className="form">
      {path ? (
        <>
          <Action run={() => setPath("")}>ファイル一覧に戻る</Action>
          <strong>{path}</strong>
          <pre>{content}</pre>
        </>
      ) : (
        r.files.map((file: string) => (
          <button
            className="file-row"
            key={file}
            onClick={() => {
              setPath(file);
              setContent("");
              void admin("remote_files", { name: r.name, path: file })
                .then(setContent)
                .catch((e) => notify(explain(e), true));
            }}
          >
            <FileText size={16} />
            {file}
          </button>
        ))
      )}
    </div>
  );
}
const auditNames: Reply = {
  bootstrap: "初期化",
  proposed: "提案登録",
  review_recorded: "レビュー記録",
  rejected: "提案拒否",
  approved: "提案承認",
  task_rolled_back: "タスク構成の復元",
  applied_directly: "直接適用",
};
export function Audit({
  openProposal,
}: {
  openProposal: (id: string) => void;
}) {
  const { notify } = useUI();
  const [items, setItems] = useState<Reply[]>([]),
    [before, setBefore] = useState<number | null>(null);
  const load = async (older = false) => {
    const page = await admin("audit", { before: older ? before : null });
    setItems((prev) => (older ? [...prev, ...page.items] : page.items));
    setBefore(page.next_before ?? null);
  };
  useEffect(() => {
    void load().catch((e) => notify(explain(e), true));
  }, []);
  return (
    <Panel title="監査記録" actions={<Refresh run={() => load()} />}>
      {items.map((e, i) => (
        <div className="audit-row" key={e.id ?? i}>
          <div>
            <strong>{auditNames[e.event] ?? e.event}</strong>
            <small>
              {e.actor} · {localTime(e.at)}
            </small>
            <Raw value={e.detail} />
          </div>
          {e.detail?.id && (
            <Action run={() => openProposal(e.detail.id)}>提案を確認</Action>
          )}
        </div>
      ))}
      {!items.length && <Empty>監査記録はない。</Empty>}
      {before !== null && (
        <Action run={() => load(true)}>過去の監査記録を取得</Action>
      )}
    </Panel>
  );
}

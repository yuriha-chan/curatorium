import { useState } from "react";
import { admin, type Reply } from "./api";
import {
  Action,
  Area,
  Check,
  Field,
  Select,
  TextInput,
  Raw,
  useUI,
} from "./ui";
import { kindLabel, endpointNames } from "./config";
type Row = { name: string; content: string };
type Mount = { instance: string; path: string; mode: string };
const rows = (files: Record<string, string> = {}) =>
  Object.entries(files).map(([name, content]) => ({ name, content }));
function Files({
  items,
  setItems,
  label = "ソースファイル",
  special,
  onReading,
}: {
  items: Row[];
  setItems: (v: Row[]) => void;
  label?: string;
  special?: (f: File, content: string) => boolean;
  onReading?: (v: boolean) => void;
}) {
  const [reading, setReading] = useState(false);
  const { notify } = useUI();
  return (
    <section className="form">
      <div className="spread">
        <h3>{label}</h3>
        <Action run={() => setItems([...items, { name: "", content: "" }])}>
          ファイルを追加
        </Action>
      </div>
      <input
        type="file"
        multiple
        disabled={reading}
        onChange={async (e) => {
          setReading(true);
          onReading?.(true);
          try {
            const next = [...items];
            for (const f of Array.from(e.target.files ?? [])) {
              const content = await f.text();
              if (special?.(f, content)) continue;
              const i = next.findIndex((x) => x.name === f.name);
              if (i >= 0) next[i] = { name: f.name, content };
              else next.push({ name: f.name, content });
            }
            setItems(next);
            notify("ファイルの内容をフォームに取り込んだ。");
          } catch (e) {
            notify(String(e), true);
          } finally {
            setReading(false);
            onReading?.(false);
            e.target.value = "";
          }
        }}
      />
      {items.map((f, i) => (
        <details key={i} open={!f.name || undefined}>
          <summary>{f.name || "新しいファイル"}</summary>
          <div className="form">
            <Field label="ファイル名">
              <TextInput
                value={f.name}
                onChange={(e) =>
                  setItems(
                    items.map((x, j) =>
                      j === i ? { ...x, name: e.target.value } : x,
                    ),
                  )
                }
              />
            </Field>
            <Field label="内容">
              <Area
                rows={8}
                value={f.content}
                onChange={(e) =>
                  setItems(
                    items.map((x, j) =>
                      j === i ? { ...x, content: e.target.value } : x,
                    ),
                  )
                }
                spellCheck={false}
              />
            </Field>
            <Action
              colorPalette="red"
              run={() => setItems(items.filter((_, j) => i !== j))}
            >
              ファイルを削除
            </Action>
          </div>
        </details>
      ))}
    </section>
  );
}
export function DefinitionEditor({
  status,
  definition,
  add,
}: {
  status: Reply;
  definition?: Reply;
  add: (c: Reply) => Promise<void>;
}) {
  const original = definition?.manifest ?? {
    name: "",
    kind: "task",
    runtime: status.runtimes?.[0] ?? "",
    command: [""],
    files: {},
    security: "",
    network: false,
    shared: false,
    endpoint: null,
  };
  const [m, setM] = useState<Reply>({ ...original }),
    [scopes, setScopes] = useState((original.scopes ?? ["basic"]).join(", ")),
    [files, setFiles] = useState(rows(original.files)),
    [context, setContext] = useState(rows(original.build?.context)),
    [mounts, setMounts] = useState<Mount[]>(
      Object.entries(original.workspace ?? {}).flatMap(([instance, v]) =>
        Object.entries(v as Reply).map(([path, mode]) => ({
          instance,
          path,
          mode: String(mode),
        })),
      ),
    ),
    [allocatable,setAllocatable] = useState<Mount[]>(Object.entries(original.workspace_allocatable ?? {}).map(([path,mode])=>({instance:"",path,mode:String(mode)}))),
    [build, setBuild] = useState(!!original.build),
    [buildNetwork, setBuildNetwork] = useState(!!original.build?.network),
    [containerfile, setContainerfile] = useState(
      original.build?.containerfile ?? "",
    ),
    [readingSource, setReadingSource] = useState(false),
    [readingBuild, setReadingBuild] = useState(false);
  const update = (k: string, v: unknown) => setM((x) => ({ ...x, [k]: v }));
  const root = m.name === "root",
    kind = root ? "task" : m.kind;
  const network = kind === "service" && !!m.network,
    shared = !root && !!m.shared;
  const endpoints = root
    ? ["admin"]
    : [
        "",
        ...(m.name === "dialogue" && kind === "task" ? ["user"] : []),
        ...(m.name === "auth" && kind === "service" && !network && !shared
          ? ["auth"]
          : []),
      ];
  const endpoint = endpoints.includes(m.endpoint ?? "")
    ? (m.endpoint ?? "")
    : endpoints[0];
  const fixed = ["root", "auth", "dialogue"].includes(m.name) || !!endpoint;
  const object = (r: Row[]) => {
    if (
      r.some((x) => !x.name) ||
      new Set(r.map((x) => x.name)).size !== r.length
    )
      throw new Error("重複しないファイル名を指定する。");
    return Object.fromEntries(r.map((x) => [x.name, x.content]));
  };
  const submit = async () => {
    if (
      !/^[a-z][a-z0-9-]*$/.test(m.name) ||
      !m.runtime ||
      !m.security?.trim() ||
      !Array.isArray(m.command) ||
      !m.command.length ||
      m.command.some((x: string) => !x) ||
      !files.length
    )
      throw new Error(
        "名前、ランタイム、起動コマンド、ソース、セキュリティ文書を指定する。",
      );
    if (!definition && Object.hasOwn(status.types, m.name))
      throw new Error("同じ名前のコンテナが存在する。");
    if (definition && !definition.draft) {
      const current = await admin("definition", { name: m.name });
      if (current?.revision !== definition.revision)
        throw new Error("定義が変更された。開き直す必要がある。");
    }
    const workspace: Record<string, Record<string, string>> = Object.create(
      null,
    );
    for (const r of mounts) {
      if (!r.instance) throw new Error("論理インスタンスを指定する。");
      workspace[r.instance] ??= Object.create(null);
      if (Object.hasOwn(workspace[r.instance], r.path))
        throw new Error("共有パスが重複している。");
      workspace[r.instance][r.path] = r.mode;
    }
    const next: Reply = {
      ...m,
      kind,
      network,
      shared,
      endpoint: endpoint || null,
      files: object(files),
    };
    if (original.instantiable !== undefined || (!fixed && m.instantiable))
      next.instantiable = !fixed && !!m.instantiable;
    else delete next.instantiable;
    if (Object.keys(workspace).length || original.workspace !== undefined)
      next.workspace = workspace;
    else delete next.workspace;
    if (m.title?.trim()) next.title=m.title.trim(); else delete next.title;
    if (new Set(allocatable.map(x=>x.path)).size !== allocatable.length) throw new Error("割り当て可能パスが重複している。");
    if (allocatable.length) next.workspace_allocatable=Object.fromEntries(allocatable.map(x=>[x.path,x.mode]));
    else delete next.workspace_allocatable;
    if (build) {
      if (!containerfile.trim()) throw new Error("Containerfileを指定する。");
      next.build = {
        containerfile,
        network: buildNetwork,
        context: object(context),
      };
    } else delete next.build;
    if (kind !== "service" || !next.protocol?.trim()) delete next.protocol;
    if (kind === "service") {
      const names = scopes.split(",").map((x:string)=>x.trim()).filter(Boolean);
      if (!names.length || names.some((x:string)=>! /^[a-z][a-z0-9-]*$/.test(x)) || new Set(names).size !== names.length)
        throw new Error("重複しないスコープ名を指定する。");
      const sorted = [...names].sort();
      if (sorted.length === 1 && sorted[0] === "basic" && original.scopes === undefined) delete next.scopes;
      else next.scopes = sorted;
    } else delete next.scopes;
    await add({ action: "define", manifest: next });
  };
  return (
    <div className="form">
      <div className="field-grid">
        <Field label="名前">
          <TextInput
            readOnly={!!definition}
            value={m.name}
            onChange={(e) => update("name", e.target.value)}
          />
        </Field>
        <Field label="表示タイトル"><TextInput value={m.title ?? ""} onChange={e=>update("title",e.target.value)}/></Field>
        <Field label="種類">
          <Select
            value={kind}
            options={["task", "service"].map((value) => ({
              value,
              label: kindLabel(value),
            }))}
            disabled={root}
            onChange={(v) => update("kind", v)}
          />
        </Field>
        <Field label="ランタイム">
          <Select
            value={m.runtime}
            options={status.runtimes ?? []}
            onChange={(v) => update("runtime", v)}
          />
        </Field>
        <Field label="エンドポイント">
          <Select
            value={endpoint}
            options={endpoints.map((value) => ({
              value,
              label: endpointNames[value],
            }))}
            onChange={(v) => update("endpoint", v)}
          />
        </Field>
      </div>
      {kind === "service" && <Field label="接続スコープ">
        <TextInput value={scopes} onChange={e=>setScopes(e.target.value)} placeholder="basic, admin" />
        <small>カンマ区切り。各スコープの操作とデータアクセスをセキュリティモデルに記述する。</small>
      </Field>}
      <div className="check-grid">
        {kind === "service" && (
          <Check checked={network} onChange={(v) => update("network", v)}>
            外部IPネットワーク
          </Check>
        )}
        {!root && (
          <Check checked={shared} onChange={(v) => update("shared", v)}>
            共有領域（RPC）
          </Check>
        )}
        <Check
          checked={m.trace_connections ?? true}
          onChange={(v) => update("trace_connections", v)}
        >
          接続イベントを記録
        </Check>
        {!fixed && (
          <Check
            checked={!!m.instantiable}
            onChange={(v) => update("instantiable", v)}
          >
            インスタンス化
          </Check>
        )}
        <Check checked={build} onChange={setBuild}>
          承認後にイメージをビルド
        </Check>
      </div>
      <div className="spread">
        <h3>/shared マウント</h3>
        <Action
          run={() =>
            setMounts([
              ...mounts,
              { instance: "default", path: "", mode: "rw" },
            ])
          }
        >
          追加
        </Action>
      </div>
      {mounts.map((r, i) => (
        <div className="field-grid" key={i}>
          <Field label="論理インスタンス">
            <TextInput
              value={r.instance}
              onChange={(e) =>
                setMounts(
                  mounts.map((x, j) =>
                    i === j ? { ...x, instance: e.target.value } : x,
                  ),
                )
              }
            />
          </Field>
          <Field label="サブディレクトリ（空欄はルート）">
            <TextInput
              value={r.path}
              onChange={(e) =>
                setMounts(
                  mounts.map((x, j) =>
                    i === j ? { ...x, path: e.target.value } : x,
                  ),
                )
              }
            />
          </Field>
          <Select
            value={r.mode}
            options={["rw", "ro"]}
            onChange={(v) =>
              setMounts(mounts.map((x, j) => (i === j ? { ...x, mode: v } : x)))
            }
          />
          <Action run={() => setMounts(mounts.filter((_, j) => i !== j))}>
            削除
          </Action>
        </div>
      ))}
      <div className="spread"><h3>動的に割り当て可能な領域</h3>
        <Action run={()=>setAllocatable([...allocatable,{instance:"",path:"",mode:"ro"}])}>追加</Action></div>
      {allocatable.map((r,i)=><div className="field-grid" key={i}>
        <Field label="承認する親ディレクトリ"><TextInput value={r.path} onChange={e=>setAllocatable(allocatable.map((x,j)=>i===j?{...x,path:e.target.value}:x))}/></Field>
        <Field label="最大許可"><Select value={r.mode} options={["ro","rw"]} onChange={v=>setAllocatable(allocatable.map((x,j)=>i===j?{...x,mode:v}:x))}/></Field>
        <Action run={()=>setAllocatable(allocatable.filter((_,j)=>i!==j))}>削除</Action>
      </div>)}
      {build && (
        <div className="form">
          <Check checked={buildNetwork} onChange={setBuildNetwork}>
            ビルド時のHTTP(S)プロキシ
          </Check>
          <Field label="Containerfile（FROMは論理ランタイム名）">
            <Area
              rows={6}
              value={containerfile}
              onChange={(e) => setContainerfile(e.target.value)}
            />
          </Field>
          <Files
            items={context}
            setItems={setContext}
            onReading={setReadingBuild}
            label="ビルドコンテキスト"
            special={(f, t) => {
              if (f.name === "Containerfile") {
                setContainerfile(t);
                return true;
              }
              return false;
            }}
          />
        </div>
      )}
      <div className="spread">
        <h3>起動コマンド</h3>
        <Action run={() => update("command", [...m.command, ""])}>
          引数を追加
        </Action>
      </div>
      {m.command.map((arg: string, i: number) => (
        <div className="spread" key={i}>
          <TextInput
            aria-label="コマンド引数"
            value={arg}
            onChange={(e) =>
              update(
                "command",
                m.command.map((x: string, j: number) =>
                  i === j ? e.target.value : x,
                ),
              )
            }
          />
          <Action
            run={() =>
              update(
                "command",
                m.command.filter((_: string, j: number) => i !== j),
              )
            }
          >
            削除
          </Action>
        </div>
      ))}
      <Files
        items={files}
        setItems={setFiles}
        onReading={setReadingSource}
        special={(f, t) => {
          if (f.name === m.name + ".md") {
            update("security", t);
            return true;
          }
          return false;
        }}
      />
      <Field label="セキュリティ設計文書">
        <Area
          rows={8}
          value={m.security}
          onChange={(e) => update("security", e.target.value)}
        />
      </Field>
      {kind === "service" && (
        <Field label="サービスのプロトコル">
          <Area
            rows={5}
            value={m.protocol ?? ""}
            onChange={(e) => update("protocol", e.target.value)}
          />
        </Field>
      )}
      <Action
        variant="solid"
        colorPalette="blue"
        disabled={readingSource || readingBuild}
        run={submit}
      >
        変更セットに追加
      </Action>
    </div>
  );
}
export function Manifest({ m }: { m: Reply }) {
  return (
    <div className="form">
      <div className="actions">
        <strong>{m.title || m.name}</strong>{m.title && <small>{m.name}</small>}
        <span>
          {kindLabel(m.kind)} · {m.runtime}
        </span>
        {m.instantiable && <span>インスタンス化可能</span>}
      </div>
      <pre>{(m.command ?? []).join(" ")}</pre>
      <div className="chips">
        {m.network && <span>外部IPネットワーク</span>}
        {m.shared && <span>共有RPC</span>}
        {m.endpoint && <span>{m.endpoint}</span>}
        {m.trace_connections === false && <span>接続記録なし</span>}
      </div>
      {Object.entries(m.workspace ?? {}).map(([i, paths]) => (
        <div key={i}>
          {i}:{" "}
          {Object.entries(paths as Reply)
            .map(
              ([p, mode]) => "/shared" + (p ? "/" + p : "") + " (" + mode + ")",
            )
            .join(", ")}
        </div>
      ))}
      {Object.entries(m.workspace_allocatable ?? {}).map(([path,mode])=><div key={path}>動的割り当て: /shared{path?"/"+path:""} ({String(mode)})</div>)}
      {m.kind === "service" && <div>接続スコープ: {(m.scopes ?? ["basic"]).join(", ")}</div>}
      {Object.entries(m.files ?? {}).map(([n, t]) => (
        <details key={n}>
          <summary>{n}</summary>
          <pre>{String(t)}</pre>
        </details>
      ))}
      <details>
        <summary>セキュリティ設計文書</summary>
        <pre>{m.security}</pre>
      </details>
      {m.protocol && (
        <details>
          <summary>プロトコル</summary>
          <pre>{m.protocol}</pre>
        </details>
      )}
      {m.build && (
        <details>
          <summary>ビルド {m.build.network ? "· HTTPプロキシ" : ""}</summary>
          <pre>{m.build.containerfile}</pre>
          {Object.entries(m.build.context ?? {}).map(([n, t]) => (
            <details key={n}>
              <summary>{n}</summary>
              <pre>{String(t)}</pre>
            </details>
          ))}
        </details>
      )}
      <Raw value={m} />
    </div>
  );
}

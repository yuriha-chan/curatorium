import type { Reply } from "./api";
export const changeNames: Record<string, string> = {
  define: "コンテナ定義",
  state: "起動状態",
  privilege: "権限",
  access: "サービス接続",
  message_access: "メッセージ送信",
  scheduler: "スケジューラー",
  build: "ビルド",
  instantiate: "インスタンス生成",
  destroy_instance: "インスタンス削除",
  instance_privilege: "個別権限",
  instance_access: "個別サービス接続",
  instance_message_access: "個別メッセージ送信",
  hooks: "構成変更フック",
  define_subtype: "サブタイプ定義",
  destroy_subtype: "サブタイプ削除",
  subtype_privilege: "サブタイプ権限",
};
export const proposalStates: Record<string, string> = {
  pending: "承認待ち",
  approved: "承認済み",
  rejected: "拒否",
  stale: "失効",
};
export const privilegeNames: Record<string, string> = {
  review: "レビューの記録",
  inspect: "管理用構成の参照",
  "inspect:design": "設計情報の参照",
  "events:read": "実行イベントの参照",
  "events:stream": "実行イベントの購読",
  instantiate: "インスタンス自律生成",
  destroy_instance: "インスタンス自律削除",
  "discussion:read": "提案スレッド参照",
  "discussion:comment": "提案スレッドへのコメント",
  "discussion:amend": "提案候補追加",
  "proposal:merge": "候補の意味的統合",
  "remote:read": "配信リポジトリ参照",
  "remote:import": "配信オブジェクトの登録",
  "remote:propose": "配信構成の提案",
};
for (const [key, label] of Object.entries(changeNames)) {
  privilegeNames["propose:" + key] = label + "の提案";
  privilegeNames["approve:" + key] = label + "の承認";
}
export const privilegeLabel = (p: string) =>
  privilegeNames[p] ? privilegeNames[p] + " (" + p + ")" : p;
export const onOff = (v: boolean) => (v ? "有効" : "無効");
export const runLabel = (v: boolean) => (v ? "起動" : "停止");
export const kindLabel = (v: string) =>
  v === "task" ? "タスク" : v === "service" ? "サービス" : v;
export const endpointNames: Record<string, string> = {
  "": "なし",
  admin: "管理 (admin)",
  user: "対話 (user)",
  auth: "認証 (auth)",
};
export const runtimeLabel = (v: string) =>
  (
    ({
      running: "稼働中",
      stopped: "停止中",
      reconciling: "反映中",
      building: "ビルド中",
      build_failed: "ビルド失敗",
      ready: "準備完了",
      removal_failed: "除去失敗",
    }) as Record<string, string>
  )[v] ??
  v ??
  "不明";
export const address = (type: string, instance: string) =>
  instance === "default" ? type : type + "/" + instance;
export const selectorKey = (s: Reply | string) => {
  if (typeof s === "string") return JSON.stringify({ type: s });
  const selector: Reply = { type: s.type };
  if (Object.hasOwn(s, "subtype")) selector.subtype = s.subtype ?? null;
  if (s.instance) selector.instance = s.instance;
  return JSON.stringify(selector);
};
export const selectorLabel = (s: Reply | string) => {
  if (typeof s === "string") return s;
  if (s.instance) return address(s.type, s.instance);
  if (Object.hasOwn(s, "subtype"))
    return s.subtype
      ? s.type + "（サブタイプ " + s.subtype + "）"
      : s.type + "（直接所属のみ）";
  return s.type + "（全インスタンス）";
};
export function draftStatus(status: Reply, draftChanges: Reply[]) {
  const preview = structuredClone(status);
  for (const c of draftChanges) {
    if (c.action === "define") {
      const m = c.manifest;
      const type = {
        kind: m.kind,
        runtime: m.runtime,
        network: m.network,
        shared: m.shared,
        workspace: m.workspace,
        workspace_allocatable: m.workspace_allocatable,
        endpoint: m.endpoint,
        scopes: m.scopes,
        instantiable: m.instantiable,
        has_build: !!m.build,
        build_status: m.build ? "building" : "ready",
        draft: true,
      };
      if (!preview.types[m.name])
        preview.containers[m.name] = {
          ...type,
          type: m.name,
          instance: "default",
          subtype: null,
          running: false,
          allow_privileges: [],
          deny_privileges: [],
        };
      preview.types[m.name] = { ...preview.types[m.name], ...type };
      if (typeof m.security === "string")
        preview.types[m.name].effective_security_models = [
          { type: m.name, subtype: null, security: m.security },
        ];
      for (const d of Object.values<Reply>(preview.containers))
        if (d.type === m.name) Object.assign(d, type);
    } else if (c.action === "define_subtype") {
      preview.subtypes ??= {};
      if (!Object.hasOwn(preview.subtypes, c.type)) preview.subtypes[c.type] = {};
      const definitions = preview.subtypes[c.type];
      const existing = Object.hasOwn(definitions, c.name) ? definitions[c.name] : {};
      definitions[c.name] = {
        security: c.security,
        workspace_allocatable: c.workspace_allocatable,
        allow_privileges: existing.allow_privileges ?? [],
        deny_privileges: existing.deny_privileges ?? [],
        draft: true,
      };
    } else if (c.action === "destroy_subtype") {
      const definitions = preview.subtypes?.[c.type];
      if (definitions && Object.hasOwn(definitions, c.name)) {
        delete definitions[c.name];
        if (!Object.keys(definitions).length) delete preview.subtypes[c.type];
        const removed = (s: Reply) => s?.type === c.type && s?.subtype === c.name;
        preview.instance_access = (preview.instance_access ?? []).filter(
          (r: Reply) => !removed(r.from) && !removed(r.to),
        );
        preview.instance_messages = (preview.instance_messages ?? []).filter(
          (r: Reply) => !removed(r.from) && !removed(r.to),
        );
      }
    } else if (c.action === "subtype_privilege") {
      const definition = preview.subtypes?.[c.type]?.[c.name];
      if (definition) {
        definition.allow_privileges = c.allow;
        definition.deny_privileges = c.deny;
        definition.draft = true;
      }
    } else if (c.action === "instantiate") {
      preview.containers[address(c.type, c.instance)] = {
        ...preview.types[c.type],
        type: c.type,
        instance: c.instance,
        subtype: c.subtype ?? null,
        workspace_allocation: c.workspace,
        running: true,
        allow_privileges: [],
        deny_privileges: [],
        draft: true,
      };
    } else if (c.action === "destroy_instance") {
      delete preview.containers[c.name];
    } else if (c.action === "build") {
      preview.types[c.name].build_status = "building";
    } else if (c.action === "hooks") {
      preview.hooks = c.targets;
    } else if (c.action === "instance_privilege") {
      Object.assign(preview.containers[c.name], {
        allow_privileges: c.allow,
        deny_privileges: c.deny,
      });
    } else if (
      c.action === "instance_access" ||
      c.action === "instance_message_access"
    ) {
      const key =
        c.action === "instance_access"
          ? "instance_access"
          : "instance_messages";
      const same = (r: Reply) =>
        selectorKey(r.from) === selectorKey(c.from) &&
        selectorKey(r.to) === selectorKey(c.to);
      if (key === "instance_access") {
        const scope: string[] = c.scope ?? ["basic"];
        const matches = preview[key].filter(same);
        preview[key] = preview[key].filter((r: Reply) => !same(r));
        for (const allow of [true, false]) {
          const remaining = matches.filter((r: Reply)=>r.allow===allow).flatMap((r:Reply)=>r.scope ?? ["basic"]).filter((x:string)=>!scope.includes(x));
          const result = [...new Set([...remaining,...(c.allow===allow?scope:[])])].sort();
          if (result.length) preview[key].push({from:c.from,to:c.to,allow,scope:result});
        }
      } else {
        preview[key] = preview[key].filter((r:Reply)=>!same(r));
        if (c.allow !== null) preview[key].push({from:c.from,to:c.to,allow:c.allow});
      }
    } else if (c.action === "state" && preview.containers[c.name]) {
      preview.containers[c.name].running = c.running;
      preview.containers[c.name].draft = true;
    } else if (c.action === "privilege") {
      preview.privileges[c.name] = c.privileges;
    } else if (c.action === "access" || c.action === "message_access") {
      const key = c.action === "access" ? "access" : "messages";
      const same = (edge: Reply) => edge[0] === c.from && edge[1] === c.to;
      if (key === "access") {
        const scope: string[] = c.scope ?? ["basic"];
        const current: string[] = preview[key].filter(same).flatMap((edge:Reply)=>edge[2] ?? ["basic"]);
        const result = (c.allow ? [...new Set([...current,...scope])] : current.filter(x=>!scope.includes(x))).sort();
        preview[key] = preview[key].filter((edge:Reply)=>!same(edge));
        if (result.length) preview[key].push([c.from,c.to,result]);
      } else {
        preview[key] = preview[key].filter((edge:Reply)=>!same(edge));
        if (c.allow) preview[key].push([c.from,c.to]);
      }
    } else if (c.action === "scheduler") preview.scheduler = c.settings;
  }
  return preview;
}

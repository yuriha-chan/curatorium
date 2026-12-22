import { useState } from "react";
import { localTime, type ExecutionEvent } from "./api";
import type { useEvents } from "./event-state";
import { Action, Empty, Panel, Refresh, Status, useUI } from "./ui";
const labels: Record<string, string> = {
  change_proposed: "構成変更を提案",
  change_approved: "構成変更を承認",
  change_rejected: "構成変更を拒否",
  task_rolled_back: "タスク構成を復元",
  activity: "タスクの進行",
  change_applied: "構成変更を直接適用",
};
export function Events({ state }: { state: ReturnType<typeof useEvents> }) {
  const { items, before, status, refresh, older } = state;
  const ids = new Set(items.map((e) => e.id)),
    children = new Map<number | null, ExecutionEvent[]>();
  for (const e of items) {
    const parent =
      e.parent != null && ids.has(e.parent) && e.parent < e.id
        ? e.parent
        : null;
    const list = children.get(parent) ?? [];
    list.push(e);
    children.set(parent, list);
  }
  return (
    <Panel
      title="実行イベント"
      actions={
        <>
          <small>{status}</small>
          <Refresh run={refresh} />
        </>
      }
    >
      {before !== null && <Action run={older}>過去のイベントを取得</Action>}
      {!items.length && <Empty>実行イベントはない。</Empty>}
      <div className="event-list">
        {(children.get(null) ?? [])
          .slice()
          .reverse()
          .map((e) => (
            <Event key={e.id} e={e} childrenById={children} />
          ))}
      </div>
    </Panel>
  );
}
function Event({
  e,
  childrenById,
}: {
  e: ExecutionEvent;
  childrenById: Map<number | null, ExecutionEvent[]>;
}) {
  const { proposal } = useUI();
  const kids = childrenById.get(e.id) ?? [];
  const [open, setOpen] = useState(true);
  return (
    <div className="event" data-event-id={e.id}>
      <div className="event-row">
        <span className={"event-dot " + (e.state ?? "")} />
        <div className="grow">
          {kids.length ? (
            <button
              className="entity-link"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            >
              {open ? "⌄" : "›"} {e.title ?? labels[e.kind] ?? e.kind}
            </button>
          ) : (
            <strong>{e.title ?? labels[e.kind] ?? e.kind}</strong>
          )}
          <small>
            {[e.actor_title ? e.actor_title + " (" + e.actor + ")" : e.actor, e.related, e.at ? localTime(e.at) : ""]
              .filter(Boolean)
              .join(" · ")}
          </small>
          {e.kind === "change_proposed" && e.related && (
            <Action
              variant="ghost"
              run={() => {
                if (e.related) proposal(e.related);
              }}
            >
              提案を確認
            </Action>
          )}
        </div>
        {e.state && (
          <Status
            tone={
              e.state === "error" ? "red" : e.state === "done" ? "teal" : "blue"
            }
          >
            {e.state}
          </Status>
        )}
      </div>
      {open && kids.length > 0 && (
        <div className="event-children">
          {kids.map((k) => (
            <Event key={k.id} e={k} childrenById={childrenById} />
          ))}
        </div>
      )}
    </div>
  );
}

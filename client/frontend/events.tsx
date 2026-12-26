import { useState, type ReactElement } from "react";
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
const stateLabels: Record<string, string> = {
  start: "実行中",
  progress: "進行中",
  done: "完了",
  error: "失敗",
};

type EventEntry = ExecutionEvent & {
  end?: ExecutionEvent;
  children: number[];
};

function eventEntries(items: ExecutionEvent[]) {
  const entries = new Map<number, EventEntry>();
  const roots: number[] = [];
  for (const e of items) {
    const parent = e.parent == null ? undefined : entries.get(e.parent);
    if (
      e.kind === "activity" &&
      (e.state === "done" || e.state === "error") &&
      parent?.kind === "activity" &&
      parent.state === "start" &&
      parent.actor === e.actor
    ) {
      parent.end = e;
    } else {
      entries.set(e.id, { ...e, children: [] });
      (parent?.children ?? roots).push(e.id);
    }
  }
  return { entries, roots: roots.reverse() };
}

export function Events({ state }: { state: ReturnType<typeof useEvents> }) {
  const { items, before, status, refresh, older } = state;
  const { entries, roots } = eventEntries(items);
  const components = new Map<number, ReactElement>();
  for (const [id, entry] of [...entries].reverse()) {
    const children = entry.children.map((childId) => components.get(childId));
    components.set(id, <Event key={id} entry={entry} children={children} />);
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
        {roots.map((id) => components.get(id))}
      </div>
    </Panel>
  );
}

function Event({
  entry,
  children,
}: {
  entry: EventEntry;
  children: (ReactElement | undefined)[];
}) {
  const { proposal } = useUI();
  const { end } = entry;
  const state = end?.state ?? entry.state;
  const title = entry.title ?? labels[entry.kind] ?? entry.kind;
  const [open, setOpen] = useState(true);
  return (
    <div className="event" data-event-id={entry.id}>
      <div className="event-row">
        <span className={"event-dot " + (state ?? "")} />
        <div className="grow">
          {children.length ? (
            <button
              type="button"
              className="event-toggle"
              aria-expanded={open}
              onClick={() => setOpen(!open)}
            >
              <span aria-hidden="true">{open ? "⌄" : "›"}</span> {title}
            </button>
          ) : (
            <strong>{title}</strong>
          )}
          <small>
            {[
              entry.actor_title
                ? `${entry.actor_title} (${entry.actor})`
                : entry.actor,
              entry.related,
              end?.related !== entry.related ? end?.related : null,
              entry.state === "start"
                ? `開始 ${localTime(entry.at)}`
                : localTime(entry.at),
              end && `終了 ${localTime(end.at)}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </small>
          {end?.title && end.title !== title && <small>{end.title}</small>}
          {entry.kind === "change_proposed" && entry.related && (
            <Action
              variant="ghost"
              run={() => {
                if (entry.related) proposal(entry.related);
              }}
            >
              提案を確認
            </Action>
          )}
        </div>
        {state && (
          <Status
            tone={
              state === "error" ? "danger" : state === "done" ? "success" : "neutral"
            }
          >
            {stateLabels[state] ?? state}
          </Status>
        )}
      </div>
      {open && children.length > 0 && (
        <div className="event-children">{children}</div>
      )}
    </div>
  );
}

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
const stateLabels: Record<string, string> = {
  start: "実行中",
  progress: "進行中",
  done: "完了",
  error: "失敗",
};

type EventRow = ExecutionEvent & {
  end?: ExecutionEvent;
  children: EventRow[];
};

function eventRows(items: ExecutionEvent[]) {
  const rows = new Map<number, EventRow>();
  const roots: EventRow[] = [];
  for (const e of items) {
    const parent = e.parent == null ? undefined : rows.get(e.parent);
    if (
      e.kind === "activity" &&
      (e.state === "done" || e.state === "error") &&
      parent?.id === e.parent &&
      parent.kind === "activity" &&
      parent.state === "start" &&
      parent.actor === e.actor
    ) {
      parent.end = e;
      rows.set(e.id, parent);
    } else {
      const row = { ...e, children: [] };
      rows.set(e.id, row);
      (parent?.children ?? roots).push(row);
    }
  }
  return roots.reverse();
}

export function Events({ state }: { state: ReturnType<typeof useEvents> }) {
  const { items, before, status, refresh, older } = state;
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
        {eventRows(items).map((row) => (
          <Event key={row.id} row={row} />
        ))}
      </div>
    </Panel>
  );
}

function Event({ row }: { row: EventRow }) {
  const { proposal } = useUI();
  const { end, children } = row;
  const state = end?.state ?? row.state;
  const title = row.title ?? labels[row.kind] ?? row.kind;
  const [open, setOpen] = useState(true);
  return (
    <div className="event" data-event-id={row.id}>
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
              row.actor_title ? `${row.actor_title} (${row.actor})` : row.actor,
              row.related,
              end?.related !== row.related ? end?.related : null,
              row.state === "start"
                ? `開始 ${localTime(row.at)}`
                : localTime(row.at),
              end && `終了 ${localTime(end.at)}`,
            ]
              .filter(Boolean)
              .join(" · ")}
          </small>
          {end?.title && end.title !== title && <small>{end.title}</small>}
          {row.kind === "change_proposed" && row.related && (
            <Action
              variant="ghost"
              run={() => {
                if (row.related) proposal(row.related);
              }}
            >
              提案を確認
            </Action>
          )}
        </div>
        {state && (
          <Status
            tone={
              state === "error" ? "red" : state === "done" ? "teal" : "gray"
            }
          >
            {stateLabels[state] ?? state}
          </Status>
        )}
      </div>
      {open && children.length > 0 && (
        <div className="event-children">
          {children.map((child) => (
            <Event key={child.id} row={child} />
          ))}
        </div>
      )}
    </div>
  );
}

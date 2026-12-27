import { useLayoutEffect, useRef, useState, type ReactElement } from "react";
import type { ExecutionEvent } from "./api";
import { Time, TimeSpan } from "./event-time";
import type { useEvents } from "./event-state";
import {
  Action,
  Empty,
  Field,
  Modal,
  Panel,
  Refresh,
  Status,
  Toggle,
  useUI,
} from "./ui";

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
  return { entries, roots };
}

export function Events({
  state,
  active,
}: {
  state: ReturnType<typeof useEvents>;
  active: boolean;
}) {
  const { items, before, status, refresh, older } = state;
  const [agentOnly, setAgentOnly] = useState(true);
  const [selected, setSelected] = useState<number | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const followEnd = useRef(true);
  useLayoutEffect(() => {
    if (active) followEnd.current = true;
  }, [active]);
  useLayoutEffect(() => {
    if (active && list.current && followEnd.current)
      list.current.scrollTop = list.current.scrollHeight;
  }, [active, items, agentOnly]);
  const { entries, roots } = eventEntries(
    agentOnly ? items.filter((item) => item.actor.startsWith("agent/")) : items,
  );
  const now = Date.now() / 1000;
  const components = new Map<number, ReactElement>();
  for (const [id, entry] of [...entries].reverse()) {
    const children = entry.children.map((childId) => components.get(childId));
    components.set(
      id,
      <Event
        key={id}
        entry={entry}
        parentActor={
          entry.parent == null ? undefined : entries.get(entry.parent)?.actor
        }
        now={now}
        select={setSelected}
        children={children}
      />,
    );
  }
  const detail = selected === null ? undefined : entries.get(selected);
  return (
    <Panel
      title="実行イベント"
      actions={
        <>
          <Toggle checked={agentOnly} onChange={setAgentOnly}>
            エージェントのみ
          </Toggle>
          <small>{status}</small>
          <Refresh run={refresh} />
        </>
      }
    >
      <div
        className="event-list"
        ref={list}
        onScroll={(e) => {
          const node = e.currentTarget;
          followEnd.current =
            node.scrollHeight - node.clientHeight - node.scrollTop < 2;
        }}
      >
        {before !== null && <Action run={older}>過去のイベントを取得</Action>}
        {roots.length ? (
          roots.map((id) => components.get(id))
        ) : (
          <Empty>
            {agentOnly
              ? "エージェントの実行イベントはない。"
              : "実行イベントはない。"}
          </Empty>
        )}
      </div>
      {detail && (
        <EventDetail entry={detail} now={now} close={() => setSelected(null)} />
      )}
    </Panel>
  );
}

function Event({
  entry,
  parentActor,
  now,
  select,
  children,
}: {
  entry: EventEntry;
  parentActor?: string;
  now: number;
  select: (id: number) => void;
  children: (ReactElement | undefined)[];
}) {
  const { proposal } = useUI();
  const { end } = entry;
  const state = end?.state ?? entry.state;
  const title = entry.title ?? labels[entry.kind] ?? entry.kind;

  const [expanded, setExpanded] = useState(true);
  return (
    <div className="event" data-event-id={entry.id}>
      <div className="event-row">
        <span className={"event-dot " + (state ?? "")} />
        <div className="grow">
          <div className="event-heading">
            {children.length > 0 && (
              <button
                type="button"
                className="event-toggle"
                aria-expanded={expanded}
                aria-label="子イベントを表示"
                onClick={() => setExpanded(!expanded)}
              >
                <span aria-hidden="true">{expanded ? "⌄" : "›"}</span>
              </button>
            )}
            <button
              type="button"
              className="event-open"
              onClick={() => select(entry.id)}
            >
              <strong>{title}</strong>
            </button>
          </div>
          <small>
            {[
              parentActor !== entry.actor ? eventActor(entry) : null,
              entry.related,
              end?.related !== entry.related ? end?.related : null,
            ]
              .filter(Boolean)
              .map((label, index) => (
                <span key={index}>{label} · </span>
              ))}
            <EventTime entry={entry} reference={now} />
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
              state === "error"
                ? "danger"
                : state === "done"
                  ? "success"
                  : "neutral"
            }
          >
            {stateLabels[state] ?? state}
          </Status>
        )}
      </div>
      {expanded && children.length > 0 && (
        <div className="event-children">{children}</div>
      )}
    </div>
  );
}

function eventActor(entry: EventEntry) {
  return entry.actor_title
    ? `${entry.actor_title} (${entry.actor})`
    : entry.actor;
}

function EventTime({
  entry,
  reference,
}: {
  entry: EventEntry;
  reference: number;
}) {
  if (entry.end || entry.state === "start" || entry.state === "progress")
    return (
      <TimeSpan start={entry.at} end={entry.end?.at} reference={reference} />
    );
  return <Time at={entry.at} reference={reference} />;
}

function commandOf(event: ExecutionEvent | undefined) {
  const command = event?.metadata?.command;
  return typeof command === "string" ? command : null;
}

function EventDetail({
  entry,
  now,
  close,
}: {
  entry: EventEntry;
  now: number;
  close: () => void;
}) {
  const { end } = entry;
  const state = end?.state ?? entry.state;
  const title = entry.title ?? labels[entry.kind] ?? entry.kind;
  const command = commandOf(entry) ?? commandOf(end);
  return (
    <Modal title={title} close={close} wide>
      <div className="event-detail">
        {state && <Field label="状態">{stateLabels[state] ?? state}</Field>}
        <Field label="時刻">
          <EventTime entry={entry} reference={now} />
        </Field>
        {end && (
          <Field label="終了時刻">
            <Time at={end.at} reference={now} />
          </Field>
        )}
        <Field label="主体">{eventActor(entry)}</Field>
        {entry.related && <Field label="関連">{entry.related}</Field>}
        {end?.title && end.title !== title && (
          <Field label="終了時の名前">{end.title}</Field>
        )}
        {command !== null && (
          <Field label="コマンド">
            <code>{command}</code>
          </Field>
        )}
      </div>
    </Modal>
  );
}

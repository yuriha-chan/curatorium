import { useCallback, useEffect, useState, useRef } from "react";
import { request, explain, type Reply, type ExecutionEvent } from "./api";
export function useEvents(logged: boolean) {
  const [items, setItems] = useState<ExecutionEvent[]>([]),
    [before, setBefore] = useState<number | null>(null),
    [status, setStatus] = useState("接続待機"),
    [revision, setRevision] = useState(0),
    [generation, setGeneration] = useState(0);
  const cursor = useRef(0);
  useEffect(() => {
    if (!logged) {
      setItems([]);
      setBefore(null);
      cursor.current = 0;
      return;
    }
    let stopped = false;
    let stream: EventSource | undefined;
    (async () => {
      try {
        const p = await request("/api/events");
        if (stopped) return;
        setItems(p.items);
        setBefore(p.next_before ?? null);
        cursor.current = p.items.at(-1)?.id ?? 0;
      } catch (e) {
        if (!stopped) setStatus(explain(e));
      }
      if (stopped) return;
      stream = new EventSource("/api/events/stream?after=" + cursor.current);
      stream.onopen = () => setStatus("リアルタイム更新中");
      stream.onmessage = (e) => {
        try {
          const item = JSON.parse(e.data);
          cursor.current = Math.max(cursor.current, item.id);
          setItems((prev) =>
            prev.some((x) => x.id === item.id) ? prev : [...prev, item],
          );
          if (["done", "error"].includes(item.state)) setRevision((x) => x + 1);
        } catch (e) {
          setStatus(explain(e));
        }
      };
      stream.onerror = () => setStatus("ストリームの再接続待ち");
      stream.addEventListener("denied", (e) => {
        setStatus(explain(JSON.parse((e as MessageEvent).data).error));
        stream?.close();
      });
    })();
    return () => {
      stopped = true;
      stream?.close();
    };
  }, [logged, generation]);
  const refresh = useCallback(() => setGeneration((g) => g + 1), []);
  const older = async () => {
    if (before === null) return;
    const p = await request("/api/events?before=" + before);
    setItems((prev) => [
      ...p.items.filter((x: Reply) => !prev.some((y) => y.id === x.id)),
      ...prev,
    ]);
    setBefore(p.next_before ?? null);
  };
  return { items, before, status, revision, refresh, older };
}

// Owns calculation ordering and local numeric state, through a typed transport.
// This module cannot access
// the application API or UI context. The renderer receives data and local actions.
import { useEffect, useRef, useState } from "react";
import type { State, UpdateWidgetState, WidgetDefinition } from "./definition";
import { errorMessage, finite, type FramebufferImage } from "./protocol";
import type { ViewNode } from "./view-data";
import { openWidgetWorker, type WidgetTransport } from "./transport";
export function useWidgetRuntime(
  validated: WidgetDefinition,
  wasm?: Uint8Array,
) {
  const [state, setState] = useState<State>(validated.state),
    [outputs, setOutputs] = useState<number[]>([]),
    [frames, setFrames] = useState<Map<string, FramebufferImage>>(new Map()),
    [viewContents, setViewContents] = useState<Map<string, ViewNode>>(
      new Map(),
    ),
    [error, setError] = useState(""),
    [working, setWorking] = useState(false),
    [generation, setGeneration] = useState(0),
    [stopped, setStopped] = useState(false);
  const latest = useRef(state),
    worker = useRef<WidgetTransport | null>(null),
    ready = useRef(false),
    busy = useRef(false),
    pending = useRef<
      {
        values: number[];
        action: number;
        coalesce: boolean;
        changed: Set<string>;
      }[]
    >([]);
  const pump = () => {
    if (
      !worker.current ||
      !ready.current ||
      busy.current ||
      !pending.current.length
    )
      return;
    const q = pending.current.shift()!;
    busy.current = true;
    setWorking(true);
    worker.current.compute(
      validated.version === 2 ? [...q.values, q.action] : q.values,
    );
  };
  const compute = (
    s: State,
    action = 0,
    coalesce = action === 0,
    changed: string[] = [],
  ) => {
    if (!wasm || !worker.current) return;
    const q = {
      values: validated.keys.map((k) => s[k]),
      action,
      coalesce,
      changed: new Set(changed),
    };
    const prev = pending.current.at(-1);
    // Only successive continuous inputs can be coalesced. Button presses
    // and pointer down/up/cancel transitions are discrete invocations.
    if (coalesce && prev?.coalesce && action === prev.action) {
      q.changed = new Set([...prev.changed, ...q.changed]);
      pending.current[pending.current.length - 1] = q;
    } else pending.current.push(q);
    pump();
  };
  const update: UpdateWidgetState = (
    patch,
    action = 0,
    coalesce = action === 0,
  ) => {
    if (
      !finite(action) ||
      Object.entries(patch).some(
        ([k, v]) => !Object.hasOwn(validated.state, k) || !finite(v),
      )
    )
      return;
    const next = { ...latest.current, ...patch };
    latest.current = next;
    setState(next);
    compute(next, action, coalesce, Object.keys(patch));
  };
  const stopWorker = () => {
    worker.current?.close();
    worker.current = null;
    ready.current = false;
    busy.current = false;
    pending.current = [];
    setWorking(false);
  };
  useEffect(() => {
    if (!wasm) return;
    ready.current = false;
    busy.current = false;
    pending.current = [];
    setError("");
    setStopped(false);
    setWorking(true);
    setFrames(new Map());
    setViewContents(new Map());
    const fail = (message: string) => {
      setError(message);
      stopWorker();
    };
    let connection: WidgetTransport;
    try {
      connection = openWidgetWorker(
        {
          wasm,
          exportName: validated.exportName,
          framebuffers: validated.framebuffers,
          views: validated.views,
        },
        (reply) => {
          if (worker.current !== connection) return;
          if (reply.type === "error") throw new Error(reply.message);
          if (reply.type === "ready") {
            if (ready.current)
              throw new Error("WASMの起動応答が重複している。");
            ready.current = true;
            pump();
            return;
          }
          if (!ready.current || !busy.current)
            throw new Error("予期しないWASMの応答である。");
          setOutputs(reply.result);
          setFrames(reply.frames);
          setViewContents(reply.views);
          const result = reply.result;
          if (validated.version === 2) {
            const patch: State = Object.create(null);
            validated.writeback.forEach((k, i) => {
              if (finite(result[i])) patch[k] = result[i];
            });
            // Advance the queued invocations with the calculation's state
            // changes, without overwriting explicit input that happened later.
            // This matters when a pointer moves while a frame is being drawn.
            const carry: State = { ...patch };
            pending.current = pending.current.map((q) => {
              for (const k of q.changed) delete carry[k];
              return {
                ...q,
                values: validated.keys.map((k, i) =>
                  Object.hasOwn(carry, k) ? carry[k] : q.values[i],
                ),
              };
            });
            const next = { ...latest.current, ...carry };
            latest.current = next;
            setState(next);
          }
          busy.current = false;
          setWorking(false);
          pump();
        },
        (message) => {
          if (worker.current === connection) fail(message);
        },
      );
    } catch (err) {
      fail(errorMessage(err));
      return;
    }
    worker.current = connection;
    // Queue the first calculation before accepting user inputs.
    compute(latest.current, 0, false);
    return () => {
      connection.close();
      worker.current = null;
      ready.current = false;
      busy.current = false;
      pending.current = [];
    };
  }, [wasm, generation]);
  return {
    state,
    outputs,
    frames,
    viewContents,
    error,
    working,
    stopped,
    hasWasm: !!wasm,
    update,
    action: (action: number) => {
      if (finite(action) && action !== 0)
        compute(latest.current, action, false);
    },
    stop: () => {
      stopWorker();
      setStopped(true);
    },
    restart: () => setGeneration((g) => g + 1),
  };
}
export type WidgetRuntime = ReturnType<typeof useWidgetRuntime>;

// Sole host-side Worker authority. It always starts the fixed script and
// sends only the closed request protocol. No raw Worker is exposed.
import {
  checkReply,
  errorMessage,
  finite,
  type CheckedReply,
  type Outputs,
  type WorkerRequest,
} from "./protocol";

export type WidgetTransport = {
  compute: (values: number[]) => void;
  close: () => void;
};
export function openWidgetWorker(
  configuration: { wasm: Uint8Array; exportName: string } & Outputs,
  receive: (reply: CheckedReply) => void,
  failure: (message: string) => void,
): WidgetTransport {
  const worker = new Worker("/widget-worker.js");
  let live = true;
  const close = () => {
    if (!live) return;
    live = false;
    worker.terminate();
  };
  const fail = (message: string) => {
    if (!live) return;
    close();
    failure(message);
  };
  const send = (message: WorkerRequest) => {
    if (live) worker.postMessage(message);
  };
  worker.onmessage = (event: MessageEvent<unknown>) => {
    if (!live) return;
    try {
      receive(checkReply(event.data, configuration));
    } catch (e) {
      fail(errorMessage(e));
    }
  };
  worker.onerror = () => fail("WASMの実行に失敗した。");
  try {
    send({
      op: "init",
      wasm: configuration.wasm,
      exportName: configuration.exportName,
      framebuffers: configuration.framebuffers,
      views: configuration.views,
    });
  } catch (e) {
    close();
    throw e;
  }
  return {
    compute(values) {
      if (!values.every(finite)) throw new Error("WASMの入力が不正である。");
      send({ op: "compute", values });
    },
    close,
  };
}

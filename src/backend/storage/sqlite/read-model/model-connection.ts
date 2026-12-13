import type { Worker } from "node:worker_threads";
import { createReadModel } from "./read-model.js";
import type { ModelFrame } from "./model-protocol.js";

export function createModelConnection() {
  let worker: Worker | undefined;
  const { readModel, publish, reopen, tick } = createReadModel(request => worker?.postMessage(request));
  return {
    readModel,
    attach(next: Worker | undefined) {
      if (next === undefined) throw new Error("read-model-worker-unavailable");
      worker = next;
      reopen();
    },
    detach(state: "rebuilding" | "degraded") { worker = undefined; publish({ state }); },
    tick,
    publish(frame: ModelFrame) { publish(frame); },
  };
}

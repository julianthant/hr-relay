import type { Worker } from "node:worker_threads";
import { createReadModel } from "./read-model.js";
import type { ModelFrame } from "./model-protocol.js";
import { refusalCauseOf } from "./refusal-cause.js";

export interface RunViewWarmer {
  readonly warmRunViews: () => void;
}

export function createModelConnection() {
  let worker: Worker | undefined;
  let warmRequested = false;
  const { readModel, publish, reopen, tick } = createReadModel(request => worker?.postMessage(request));
  return {
    readModel,
    attach(next: Worker | undefined) {
      if (next === undefined) throw new Error("read-model-worker-unavailable");
      worker = next;
      if (warmRequested) worker.postMessage({ kind: "model-warm" });
      reopen();
    },
    detach(state: "rebuilding" | "degraded", failure: Error) {
      worker = undefined;
      publish(state === "degraded" ? { state, cause: refusalCauseOf(failure) } : { state });
    },
    tick,
    warmRunViews: () => {
      if (warmRequested) return;
      worker?.postMessage({ kind: "model-warm" });
      warmRequested = true;
    },
    publish(frame: ModelFrame) { publish(frame); },
  };
}

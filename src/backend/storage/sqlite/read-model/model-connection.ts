import type { Worker } from "node:worker_threads";
import { createReadModel } from "./read-model.js";
import type { ModelFrame, ModelRequest, ViewKey } from "./model-protocol.js";

export function createModelConnection() {
  let worker: Worker | undefined;
  const open = new Map<ViewKey, number>();
  const post = (request: ModelRequest) => worker?.postMessage(request);
  const { readModel, publish } = createReadModel(request => {
    if (request.kind !== "model-tick") {
      const count = open.get(request.key) ?? 0;
      if (request.kind === "model-open") open.set(request.key, count + 1);
      else if (count > 1) open.set(request.key, count - 1);
      else open.delete(request.key);
    }
    post(request);
  });
  return {
    readModel,
    attach(next: Worker | undefined) {
      if (next === undefined) throw new Error("read-model-worker-unavailable");
      worker = next;
      for (const [key, count] of open) {
        for (let index = 0; index < count; index += 1) post({ kind: "model-open", key });
      }
    },
    detach(state: "rebuilding" | "degraded") { worker = undefined; publish({ state }); },
    tick() { post({ kind: "model-tick" }); },
    publish(frame: ModelFrame) { publish(frame); },
  };
}

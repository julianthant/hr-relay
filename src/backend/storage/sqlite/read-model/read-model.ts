import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { createModelBodyCache } from "./body-cache.js";
import type { ModelFrame, ModelRequest, ViewKey } from "./model-protocol.js";

interface ModelPosition {
  readonly generation: number;
  readonly seq: number;
  readonly state: ModelFrame["state"];
}
interface ReadyBody {
  readonly generation: number;
  readonly seq: number;
  readonly body: string;
}
export interface ReadModel {
  position(): ModelPosition;
  body(view: ViewKey): ReadyBody | undefined;
  whenAt(seq: number, signal: AbortSignal): Promise<void>;
  open(view: ViewKey, signal: AbortSignal): Promise<string>;
}

const failureCode = "DASHBOARD_READ_MODEL_UNAVAILABLE";
function unavailable(cause?: unknown): Error {
  return Object.assign(new Error(ERROR_CATALOG[failureCode].text, { cause }), { name: "DashboardReadModelError", code: failureCode });
}

export function createReadModel(send: (request: ModelRequest) => void, maxBodyBytes?: number) {
  let position: ModelPosition = Object.freeze({ generation: 1, seq: 0, state: "rebuilding" });
  const bodies = createModelBodyCache<ReadyBody>(maxBodyBytes);
  const pending = new Set<() => void>();
  const body = (view: ViewKey) => position.state === "live" ? bodies.get(view) : undefined;
  function wait<Value>(read: () => Value | undefined, signal: AbortSignal, request: ModelRequest): Promise<Value> {
    return new Promise((resolve, reject) => {
      const finish = () => { pending.delete(settle); signal.removeEventListener("abort", abort); };
      const abort = () => { finish(); reject(unavailable(signal.reason)); };
      const settle = () => {
        if (position.state === "degraded") { finish(); reject(unavailable()); return; }
        const value = read();
        if (value !== undefined) { finish(); resolve(value); }
      };
      if (signal.aborted) { abort(); return; }
      if (position.state === "degraded") { settle(); return; }
      pending.add(settle);
      signal.addEventListener("abort", abort, { once: true });
      try { send(request); settle(); }
      catch (error) { finish(); reject(unavailable(error)); }
    });
  }
  function publish(frame: ModelFrame): void {
    const { generation, seq } = position;
    if (frame.state === "live") {
      for (const key of frame.removed) bodies.remove(key);
      for (const item of frame.views) bodies.set(item.key, Object.freeze({ generation, seq: frame.seq, body: item.body }), item.pinned);
      position = Object.freeze({ generation, seq: frame.seq, state: "live" });
    } else {
      bodies.clear();
      position = Object.freeze({ generation: generation + Number(frame.state === "rebuilding"), seq, state: frame.state });
    }
    for (const settle of pending) settle();
  }
  const readModel: ReadModel = Object.freeze({
    position: () => position,
    body,
    whenAt: (seq: number, signal: AbortSignal) => wait(() => position.state === "live" && position.seq >= seq ? true : undefined,
      signal, { kind: "model-tick" }).then(() => undefined),
    open: (key: ViewKey, signal: AbortSignal) => {
      if (!signal.aborted && position.state !== "degraded") {
        signal.addEventListener("abort", () => send({ kind: "model-release", key }), { once: true });
      }
      return wait(() => body(key)?.body, signal, { kind: "model-open", key });
    },
  });
  return { readModel, publish };
}

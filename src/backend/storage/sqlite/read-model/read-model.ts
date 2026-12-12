import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { createModelBodyCache } from "./body-cache.js";
import type { ModelFrame, ModelRequest, QueueInput, ViewKey } from "./model-protocol.js";

interface ModelPosition {
  readonly generation: number;
  readonly seq: number;
  readonly state: ModelFrame["state"];
}
interface ReadyBody {
  readonly generation: number;
  readonly seq: number;
  readonly body: string;
  readonly processRevision?: number | undefined;
  readonly validUntil?: number | undefined;
}
export interface ReadModel {
  position(): ModelPosition;
  body(view: ViewKey): ReadyBody | undefined;
  whenAt(seq: number, signal: AbortSignal): Promise<void>;
  open(view: ViewKey, signal: AbortSignal, queue?: QueueInput): Promise<string>;
}

const failureCode = "DASHBOARD_READ_MODEL_UNAVAILABLE";
export class DashboardReadModelError extends Error {
  readonly code = failureCode;
  constructor(cause?: unknown) {
    super(ERROR_CATALOG[failureCode].text, { cause });
    this.name = "DashboardReadModelError";
  }
}

type RequestBody = { readonly kind: "model-tick" } | { readonly kind: "model-open" | "model-release"; readonly key: ViewKey; readonly queue?: QueueInput };
interface Host {
  position: ModelPosition;
  queue?: QueueInput;
  issued: number;
  acknowledged: number;
  readonly bodies: ReturnType<typeof createModelBodyCache<ReadyBody>>;
  readonly pending: Set<(failed?: readonly ViewKey[]) => void>;
  readonly opens: Map<ViewKey, number>;
  readonly send: (request: ModelRequest) => void;
}

function bodyOf(host: Host, view: ViewKey): ReadyBody | undefined {
  if (host.position.state !== "live") return undefined;
  const body = host.bodies.get(view);
  if (body !== undefined) host.send({ kind: "model-touch", key: view });
  return body;
}

function issue(host: Host, request: RequestBody): number {
  host.issued += 1;
  host.send(request.kind === "model-tick" ? { kind: request.kind, request: host.issued } : { ...request, request: host.issued });
  return host.issued;
}

function wait<Value>(host: Host, read: (request: number) => Value | undefined, signal: AbortSignal, request: RequestBody): Promise<Value> {
  return new Promise((resolve, reject) => {
    let mine = Infinity;
    const finish = () => { host.pending.delete(settle); signal.removeEventListener("abort", abort); };
    const abort = () => { finish(); reject(new DashboardReadModelError(signal.reason)); };
    const settle = (failed?: readonly ViewKey[]) => {
      const refused = request.kind === "model-open" && host.acknowledged >= mine && failed?.includes(request.key);
      if (host.position.state === "degraded" || refused === true) { finish(); reject(new DashboardReadModelError()); return; }
      const value = read(mine);
      if (value !== undefined) { finish(); resolve(value); }
    };
    if (signal.aborted) { abort(); return; }
    if (host.position.state === "degraded") { settle(); return; }
    host.pending.add(settle);
    signal.addEventListener("abort", abort, { once: true });
    try { mine = issue(host, request); settle(); }
    catch (error) { finish(); reject(new DashboardReadModelError(error)); }
  });
}

function release(host: Host, key: ViewKey): void {
  const count = host.opens.get(key) ?? 0;
  if (count > 1) host.opens.set(key, count - 1);
  else host.opens.delete(key);
  issue(host, { kind: "model-release", key });
}

function openRequest(host: Host, key: ViewKey): RequestBody {
  const queue = key.startsWith("queue-day:") ? host.queue : undefined;
  return { kind: "model-open", key, ...(queue === undefined ? {} : { queue }) };
}

function openView(host: Host, key: ViewKey, signal: AbortSignal, queue?: QueueInput): Promise<string> {
  if (!signal.aborted && host.position.state !== "degraded") {
    if (queue !== undefined) host.queue = queue;
    host.opens.set(key, (host.opens.get(key) ?? 0) + 1);
    signal.addEventListener("abort", () => { release(host, key); }, { once: true });
  }
  return wait(host, request => host.acknowledged >= request ? bodyOf(host, key)?.body : undefined, signal, openRequest(host, key));
}

function publish(host: Host, frame: ModelFrame): void {
  const { generation, seq } = host.position;
  if (frame.state === "live") {
    host.bodies.apply(frame.removed, frame.views.map(({ key, body, pinned, processRevision, validUntil }) => ({
      key, pinned, value: Object.freeze({ generation, seq: frame.seq, body, ...(processRevision === undefined ? {} : { processRevision }),
        ...(validUntil === undefined ? {} : { validUntil }) }),
    })));
    host.acknowledged = frame.acknowledged;
    host.position = Object.freeze({ generation, seq: frame.seq, state: "live" });
  } else {
    host.bodies.clear();
    host.acknowledged = 0;
    host.position = Object.freeze({ generation: generation + Number(frame.state === "rebuilding"), seq, state: frame.state });
  }
  for (const settle of host.pending) settle(frame.state === "live" ? frame.failed : undefined);
}

function reopen(host: Host): void {
  for (const [key, count] of host.opens) {
    for (let index = 0; index < count; index += 1) issue(host, openRequest(host, key));
  }
}

export function createReadModel(send: (request: ModelRequest) => void, maxBodyBytes?: number) {
  const host: Host = { position: Object.freeze({ generation: 1, seq: 0, state: "rebuilding" }), issued: 0, acknowledged: 0,
    bodies: createModelBodyCache<ReadyBody>(maxBodyBytes), pending: new Set(), opens: new Map(), send };
  const readModel: ReadModel = Object.freeze({
    position: () => host.position,
    body: (view: ViewKey) => bodyOf(host, view),
    whenAt: (seq: number, signal: AbortSignal) => wait(host, () => host.position.state === "live" && host.position.seq >= seq ? true : undefined,
      signal, { kind: "model-tick" }).then(() => undefined),
    open: (key: ViewKey, signal: AbortSignal, queue?: QueueInput) => openView(host, key, signal, queue),
  });
  return { readModel, publish: (frame: ModelFrame) => { publish(host, frame); }, reopen: () => { reopen(host); }, tick: () => { issue(host, { kind: "model-tick" }); } };
}

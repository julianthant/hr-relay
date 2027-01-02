import { DashboardReadModelError } from "../authority-errors.js";
import { createModelBodyCache } from "./body-cache.js";
import type { ModelFrame, ModelRequest, QueueInput, ViewBody, ViewKey, ViewRefusal } from "./model-protocol.js";
import { ModelRefusalError, type RefusalCause } from "./refusal-cause.js";

interface ModelPosition {
  readonly generation: number;
  readonly seq: number;
  readonly state: ModelFrame["state"];
}
type ReadyBody = Readonly<Omit<ViewBody, "key" | "pinned" | "bodySeq"> & { generation: number; seq: number }>;
type CachedBody = Readonly<{ body: string; ready: ReadyBody; acknowledged: number }>;
type ViewFloor = Readonly<{ request: number; position: number }>;
type OpenOptions = {
  onIssued?: ((request: number) => void) | undefined;
  minimum?: () => ViewFloor | undefined;
  onSelected?: () => void;
};

export interface ReadModel {
  position(): ModelPosition;
  body(view: ViewKey, minimum?: ViewFloor): ReadyBody | undefined;
  whenAt(seq: number, signal: AbortSignal): Promise<void>;
  open(view: ViewKey, signal: AbortSignal, queue?: QueueInput, options?: OpenOptions): Promise<string>;
}

const runFacts = new WeakMap<ReadModel, string>();

export function setRunViewFacts(model: ReadModel, facts: string): void {
  runFacts.set(model, facts);
}

type RequestBody = { readonly kind: "model-tick" } | { readonly kind: "model-release"; readonly key: ViewKey; readonly openId: number }
  | { readonly kind: "model-open"; readonly reopen?: number; readonly key: ViewKey; readonly queue?: QueueInput };
type Refusals = ReadonlyMap<number, RefusalCause>;
type HeldOpen = OpenOptions & { request: number };
interface Host {
  position: ModelPosition;
  degradedBy?: RefusalCause | undefined;
  queue?: QueueInput;
  issued: number;
  readonly bodies: ReturnType<typeof createModelBodyCache<CachedBody>>;
  readonly pending: Set<(refused?: Refusals) => void>;
  readonly opens: Map<ViewKey, Map<number, HeldOpen>>;
  readonly facts: () => string | undefined;
  readonly send: (request: ModelRequest) => void;
}

function bodyOf(host: Host, view: ViewKey, minimum?: ViewFloor, opened = 0): ReadyBody | undefined {
  if (host.position.state !== "live") return undefined;
  const cached = host.bodies.get(view);
  if (cached === undefined || cached.acknowledged < Math.max(opened, minimum?.request ?? 0)
    || cached.ready.seq < (minimum?.position ?? 0)) return undefined;
  host.send({ kind: "model-touch", key: view });
  return cached.ready;
}

function issue(host: Host, request: RequestBody): number {
  const issued = ++host.issued;
  const open = request.kind === "model-open" ? host.opens.get(request.key)?.get(request.reopen ?? issued) : undefined;
  if (open !== undefined) {
    open.request = issued;
    open.onIssued?.(issued);
  }
  const facts = request.kind === "model-open" && request.key.startsWith("run-") ? host.facts() : undefined;
  const minimumPosition = open?.minimum?.()?.position;
  host.send({ ...request, request: issued, ...(facts === undefined ? {} : { facts }),
    ...(minimumPosition === undefined ? {} : { minimumPosition }) });
  return issued;
}

function wait<Value>(host: Host, read: (request: number) => Value | undefined, signal: AbortSignal, request: RequestBody): Promise<Value> {
  return new Promise((resolve, reject) => {
    let mine = Infinity;
    const finish = () => { host.pending.delete(settle); signal.removeEventListener("abort", abort); };
    const abort = () => {
      finish();
      reject(new DashboardReadModelError(signal.reason));
    };
    const settle = (refused?: Refusals) => {
      const degraded = host.position.state === "degraded", cause = degraded ? host.degradedBy : refused?.get(mine);
      if (degraded || cause !== undefined) {
        finish();
        reject(new DashboardReadModelError(cause === undefined ? undefined : new ModelRefusalError(cause)));
        return;
      }
      const current = request.kind === "model-open" ? host.opens.get(request.key)?.get(mine)?.request : mine;
      const value = current === undefined ? undefined : read(current);
      if (value !== undefined) { finish(); resolve(value); }
    };
    if (signal.aborted) { abort(); return; }
    if (host.position.state === "degraded") { settle(); return; }
    host.pending.add(settle);
    signal.addEventListener("abort", abort, { once: true });
    try { mine = issue(host, request); settle(); }
    catch (error) {
      finish();
      reject(new DashboardReadModelError(error));
    }
  });
}

function release(host: Host, key: ViewKey, token: number): void {
  const opens = host.opens.get(key);
  if (!opens?.delete(token)) return;
  if (opens.size === 0) host.opens.delete(key);
  issue(host, { kind: "model-release", key, openId: token });
}

function openRequest(host: Host, key: ViewKey, reopen?: number): RequestBody {
  const queue = key.startsWith("queue-day:") ? host.queue : undefined;
  return { kind: "model-open", key, ...(reopen === undefined ? {} : { reopen }), ...(queue === undefined ? {} : { queue }) };
}

function openView(host: Host, key: ViewKey, signal: AbortSignal,
  { queue, onIssued, minimum, onSelected }: OpenOptions & { queue: QueueInput | undefined }): Promise<string> {
  if (!signal.aborted && host.position.state !== "degraded") {
    if (queue !== undefined) host.queue = queue;
    const token = host.issued + 1;
    const opens = host.opens.get(key) ?? new Map<number, HeldOpen>();
    opens.set(token, { request: token, onIssued, minimum });
    host.opens.set(key, opens);
    signal.addEventListener("abort", () => { release(host, key, token); }, { once: true });
  }
  return wait(host, request => {
    const selected = bodyOf(host, key, minimum?.(), request);
    if (selected !== undefined) onSelected?.();
    return selected?.body;
  }, signal, openRequest(host, key));
}

function refuseOpens(host: Host, { key, cause }: ViewRefusal, acknowledged: number, refused: Map<number, RefusalCause>): void {
  const opens = host.opens.get(key);
  if (opens === undefined) return;
  for (const [token, { request }] of opens) {
    if (request > acknowledged) continue;
    refused.set(token, cause);
    opens.delete(token);
  }
  if (opens.size === 0) host.opens.delete(key);
}

function publish(host: Host, frame: ModelFrame): void {
  const { generation, seq } = host.position;
  const refused = new Map<number, RefusalCause>();
  if (frame.state === "live") {
    for (const refusal of frame.failed ?? []) refuseOpens(host, refusal, frame.acknowledged, refused);
    host.bodies.apply(frame.removed, frame.views.map(({ key, pinned, bodySeq, ...view }) => ({
      key, pinned, value: { body: view.body, ready: Object.freeze({ generation, seq: bodySeq ?? frame.seq, ...view }), acknowledged: frame.acknowledged },
    })));
    host.position = Object.freeze({ generation, seq: frame.seq, state: "live" });
  } else {
    host.bodies.clear();
    host.degradedBy = frame.state === "degraded" ? frame.cause : undefined;
    host.position = Object.freeze({ generation: generation + Number(frame.state === "rebuilding"), seq, state: frame.state });
  }
  for (const settle of host.pending) settle(refused);
}

function reopen(host: Host): void {
  for (const [key, opens] of host.opens) {
    for (const token of opens.keys()) issue(host, openRequest(host, key, token));
  }
}

export function createReadModel(send: (request: ModelRequest) => void, maxBodyBytes?: number) {
  const host: Host = { position: Object.freeze({ generation: 1, seq: 0, state: "rebuilding" }), issued: 0,
    bodies: createModelBodyCache<CachedBody>(maxBodyBytes), pending: new Set(), opens: new Map(), facts: () => runFacts.get(readModel), send };
  const readModel: ReadModel = Object.freeze({
    position: () => host.position,
    body: (view: ViewKey, minimum?: ViewFloor) => bodyOf(host, view, minimum),
    whenAt: (seq: number, signal: AbortSignal) => wait(host, () => host.position.state === "live" && host.position.seq >= seq ? true : undefined,
      signal, { kind: "model-tick" }).then(() => undefined),
    open: (key: ViewKey, signal: AbortSignal, queue?: QueueInput, options?: OpenOptions) => openView(host, key, signal, { queue, ...options }),
  });
  return { readModel, publish: (frame: ModelFrame) => { publish(host, frame); }, reopen: () => { reopen(host); }, tick: () => { issue(host, { kind: "model-tick" }); } };
}

import type { ErrorCatalogCode } from "../../models/failures/error-catalog.js";
import { SETTINGS_READ_DEADLINE_MS, readWithDeadline } from "../client/read-deadline.js";

export class SettingsReadSuperseded extends Error {}
export type RetainedRead<Value> =
  | Readonly<{ state: "idle"; value?: undefined; error?: undefined }>
  | Readonly<{ state: "loading"; value?: Value; error?: undefined; refusal?: { error: unknown } }>
  | Readonly<{ state: "loaded"; value: Value; source?: object; error?: undefined }>
  | Readonly<{ state: "failed"; value?: Value; error: unknown }>;
export type SettingsReadInvalidation = "retain" | "retain-deferred" | "defer";
type ReadOwner = { signal: AbortSignal; current: () => boolean };
type Reader<Value> = (signal: AbortSignal) => Promise<Value>;
type ReadRequest<Value> = {
  reader: Reader<Value>;
  code: ErrorCatalogCode;
  milliseconds: number;
  signal: AbortSignal | undefined;
  current: ReadOwner["current"] | undefined;
  owner: ReadOwner | AbortSignal | undefined;
};
type ReadLifetime = { active: () => boolean; release: () => void };

type RetainedValue<Value> = Extract<RetainedRead<Value>, { state: "idle" | "loaded" }>;

function beforeRead<Value>(snapshot: RetainedRead<Value>): Exclude<RetainedRead<Value>, { state: "loading" }> {
  if (snapshot.state !== "loading") return snapshot;
  if (snapshot.refusal !== undefined) return { state: "failed", value: snapshot.value, error: snapshot.refusal.error };
  return retainedValue(snapshot.value);
}

function retainedValue<Value>(value: Value | undefined): RetainedValue<Value> {
  return value === undefined ? { state: "idle" } : { state: "loaded", value };
}

function readingWith<Value>(previous: Exclude<RetainedRead<Value>, { state: "loading" }>, keepRefusal: boolean): RetainedRead<Value> {
  const refusal = keepRefusal && previous.state === "failed" ? { refusal: { error: previous.error } } : undefined;
  return { state: "loading", value: previous.value, ...refusal };
}

function requireReadOwner(active: boolean, signal: AbortSignal | undefined, current: ReadOwner["current"] | undefined, cancel: () => void): void {
  if (!active || signal?.aborted === true) throw new SettingsReadSuperseded();
  if (current?.() === false) {
    cancel();
    throw new SettingsReadSuperseded();
  }
}

function createReadRequests<Value>(hasReaders: () => boolean, run: (request: ReadRequest<Value>, lifetime: ReadLifetime) => Promise<Value>) {
  let sequence = 0;
  let pending: Promise<Value> | undefined;
  let shared: AbortController | undefined;
  let last: ReadRequest<Value> | undefined;
  const release = () => {
    pending = undefined;
    shared = undefined;
  };
  const retire = () => {
    sequence += 1;
    pending = undefined;
    shared?.abort();
    shared = undefined;
  };
  const read = (reader: Reader<Value>, code: ErrorCatalogCode, milliseconds = SETTINGS_READ_DEADLINE_MS, owner?: ReadOwner | AbortSignal | "subscribers") => {
    if (owner === "subscribers") {
      if (!hasReaders()) return Promise.reject(new SettingsReadSuperseded());
      if (pending !== undefined) return pending;
      shared = new AbortController();
      owner = { signal: shared.signal, current: hasReaders };
    }
    const { signal, current } = owner !== undefined && "signal" in owner ? owner : { signal: owner, current: undefined };
    if (signal?.aborted) return Promise.reject(new SettingsReadSuperseded());
    last = { reader, code, milliseconds, signal, current, owner };
    if (pending !== undefined) return pending;
    sequence += 1;
    const started = sequence;
    const active = () => started === sequence;
    const releaseCurrent = () => {
      if (active()) release();
    };
    const reading = run(last, { active, release: releaseCurrent });
    if (active()) pending = reading;
    return reading;
  };
  const restart = () => last === undefined || last.signal?.aborted ? undefined : read(last.reader, last.code, last.milliseconds, last.owner);
  return { read, restart, retire, pending: () => pending !== undefined, cancelShared: () => shared?.abort() };
}

function readSnapshot<Value>(
  { reader, code, milliseconds, signal, current }: ReadRequest<Value>,
  { active, release }: ReadLifetime,
  snapshot: () => RetainedRead<Value>,
  { publish, supersede }: { publish: (next: RetainedRead<Value>) => void; supersede: () => void },
): Promise<Value> {
  const held = snapshot();
  const previous = beforeRead(held);
  const cancel = () => {
    if (active() && snapshot().state === "loading") {
      supersede();
      publish(held.state === "loading" && held.value === undefined && held.refusal === undefined ? held : previous);
    }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  publish(readingWith<Value>(previous, held.state === "loading" && held.refusal !== undefined));
  return readWithDeadline(reader, code, milliseconds, signal).then(value => {
    requireReadOwner(active(), signal, current, cancel);
    publish({ state: "loaded", value });
    return value;
  }, (error: unknown) => {
    requireReadOwner(active(), signal, current, cancel);
    if (error instanceof SettingsReadSuperseded) cancel();
    else publish({ state: "failed", value: snapshot().value, error });
    throw error;
  }).finally(() => {
    signal?.removeEventListener("abort", cancel);
    release();
  });
}

export function createSettingsRead<Value>(invalidation?: SettingsReadInvalidation) {
  let snapshot: RetainedRead<Value> = { state: "idle" };
  let stale = 0;
  const listeners = new Map<() => void, (() => boolean) | undefined>();
  const hasReaders = () => [...listeners.values()].some(owns => owns?.());
  const publish = (next: RetainedRead<Value>) => {
    snapshot = next;
    for (const listener of listeners.keys()) listener();
  };
  const supersede = (): void => {
    requests.retire();
    if (stale > 0 && snapshot.state === "loading" && snapshot.value === undefined) return;
    snapshot = retainedValue(snapshot.value);
  };
  const current = (): RetainedRead<Value> => snapshot;
  const requests = createReadRequests<Value>(hasReaders, (request, lifetime) => readSnapshot(request, lifetime, current, { publish, supersede }));
  return {
    snapshot: current,
    stale: () => stale,
    supersede,
    idle: () => listeners.size === 0 && !requests.pending(),
    subscribe(this: void, listener: () => void, owns?: () => boolean) {
      listeners.set(listener, owns);
      return () => {
        listeners.delete(listener);
        if (!hasReaders()) requests.cancelShared();
      };
    },
    read: requests.read,
    reset() {
      requests.retire();
      snapshot = { state: "idle" };
    },
    accept(value: Value, source?: object) {
      requests.retire();
      publish({ state: "loaded", value, ...(source !== undefined && { source }) });
    },
    invalidate() {
      requests.retire();
      stale += 1;
      publish(invalidation === "retain" || invalidation === "retain-deferred" ? readingWith<Value>(beforeRead<Value>(snapshot), true) : { state: "loading" });
      if (invalidation !== "defer" && invalidation !== "retain-deferred") void requests.restart()?.catch(current);
    },
  };
}

export type SettingsRead<Value> = ReturnType<typeof createSettingsRead<Value>>;

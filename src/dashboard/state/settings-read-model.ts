import { useMemo, useRef } from "react";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { SETTINGS_READ_DEADLINE_MS, readWithDeadline } from "../client/read-deadline.js";
import type { ErrorCatalogCode } from "../../models/failures/error-catalog.js";
import { useDashboardCommandBinding } from "./client-context-model.js";
import { onKeptResultsDropped } from "./async-resource.js";

export class SettingsReadSuperseded extends Error {}

export type RetainedRead<Value> =
  | Readonly<{ state: "idle"; value?: undefined; error?: undefined }>
  | Readonly<{ state: "loading"; value?: Value; error?: undefined; refusal?: { error: unknown } }>
  | Readonly<{ state: "loaded"; value: Value; error?: undefined }>
  | Readonly<{ state: "failed"; value?: Value; error: unknown }>;
function beforeRead<Value>(snapshot: RetainedRead<Value>): Exclude<RetainedRead<Value>, { state: "loading" }> {
  if (snapshot.state !== "loading") return snapshot;
  if (snapshot.refusal !== undefined) return { state: "failed", value: snapshot.value, error: snapshot.refusal.error };
  return snapshot.value === undefined ? { state: "idle" } : { state: "loaded", value: snapshot.value };
}

function readingWith<Value>(previous: Exclude<RetainedRead<Value>, { state: "loading" }>, keepRefusal: boolean): RetainedRead<Value> {
  const refusal = keepRefusal && previous.state === "failed" ? { refusal: { error: previous.error } } : undefined;
  return { state: "loading", value: previous.value, ...refusal };
}

export type SettingsReadInvalidation = "retain" | "retain-deferred" | "defer";
type ReadOwner = { signal: AbortSignal; current: () => boolean };

function requireReadOwner(active: boolean, signal: AbortSignal | undefined, current: ReadOwner["current"] | undefined, cancel: () => void): void {
  if (!active || signal?.aborted === true) throw new SettingsReadSuperseded();
  if (current?.() === false) {
    cancel();
    throw new SettingsReadSuperseded();
  }
}

export function createSettingsRead<Value>(invalidation?: SettingsReadInvalidation) {
  let snapshot: RetainedRead<Value> = { state: "idle" };
  let pending: Promise<Value> | undefined;
  let sequence = 0, stale = 0;
  let last: { read: (signal: AbortSignal) => Promise<Value>; code: ErrorCatalogCode; milliseconds: number; signal: AbortSignal | undefined; owner: ReadOwner | AbortSignal | undefined } | undefined;
  const listeners = new Set<() => void>();
  const supersede = (): void => { sequence += 1; pending = undefined; snapshot = snapshot.value === undefined ? { state: "idle" } : { state: "loaded", value: snapshot.value }; };
  const publish = (next: RetainedRead<Value>): void => { snapshot = next; for (const listener of listeners) listener(); };
  const startRead = (reader: (signal: AbortSignal) => Promise<Value>, code: ErrorCatalogCode, milliseconds = SETTINGS_READ_DEADLINE_MS, owner?: ReadOwner | AbortSignal): Promise<Value> => {
    const { signal, current } = owner !== undefined && "signal" in owner ? owner : { signal: owner, current: undefined };
    if (signal?.aborted) return Promise.reject(new SettingsReadSuperseded());
    last = { read: reader, code, milliseconds, signal, owner };
    if (pending !== undefined) return pending;
    const started = ++sequence, previous = beforeRead(snapshot);
    const cancel = () => {
      if (started === sequence && snapshot.state === "loading") { supersede(); publish(previous); }
    };
    signal?.addEventListener("abort", cancel, { once: true });
    publish(readingWith<Value>(previous, snapshot.state === "loading" && snapshot.refusal !== undefined));
    const reading = readWithDeadline(reader, code, milliseconds, signal).then(value => {
      requireReadOwner(started === sequence, signal, current, cancel);
      publish({ state: "loaded", value });
      return value;
    }, (error: unknown) => {
      requireReadOwner(started === sequence, signal, current, cancel);
      if (error instanceof SettingsReadSuperseded) cancel();
      else publish({ state: "failed", value: snapshot.value, error });
      throw error;
    }).finally(() => {
      signal?.removeEventListener("abort", cancel);
      if (started === sequence) pending = undefined;
    });
    if (started === sequence) pending = reading;
    return reading;
  };
  return {
    snapshot: () => snapshot, stale: () => stale, supersede,
    idle: () => listeners.size === 0 && pending === undefined,
    subscribe(this: void, listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    read: startRead,
    reset() { sequence += 1; pending = undefined; snapshot = { state: "idle" }; },
    accept(value: Value) { sequence += 1; pending = undefined; publish({ state: "loaded", value }); },
    invalidate() {
      sequence += 1; pending = undefined; stale += 1;
      publish(invalidation === "retain" || invalidation === "retain-deferred" ? readingWith<Value>(beforeRead(snapshot), true) : { state: "loading" });
      if (invalidation === "defer" || invalidation === "retain-deferred" || last === undefined || last.signal?.aborted) return;
      void startRead(last.read, last.code, last.milliseconds, last.owner).catch(() => snapshot);
    },
  };
}
export type SettingsRead<Value> = ReturnType<typeof createSettingsRead<Value>>;
export const SETTINGS_READS_LIMIT = 16;
type SettingsReadLifecycle = Pick<SettingsRead<unknown>, "idle" | "invalidate" | "reset">;
type ReadIdentity = { authority: object; coordinate: string; name: string };
type ReadOptions = { name: string; invalidation?: SettingsReadInvalidation; shared?: boolean };
type SharedReads = Map<ReadIdentity, SettingsReadLifecycle>;
const sharedReads = new WeakMap<object, SharedReads>();

function trimReads<Key>(reads: Map<Key, SettingsReadLifecycle>, keep?: Key) {
  for (const [key, resource] of reads) {
    if (reads.size <= SETTINGS_READS_LIMIT) break;
    if (key === keep || !resource.idle()) continue;
    resource.reset();
    reads.delete(key);
  }
}

function sharedSettingsRead<Value>(client: object, key: ReadIdentity, invalidation?: SettingsReadInvalidation): SettingsRead<Value> {
  const reads: SharedReads = sharedReads.get(client) ?? new Map();
  sharedReads.set(client, reads);
  for (const [held, resource] of reads) {
    if (held.authority === key.authority && held.coordinate === key.coordinate && held.name === key.name) {
      reads.delete(held);
      reads.set(held, resource);
      return resource as SettingsRead<Value>;
    }
  }
  const read = createSettingsRead<Value>(invalidation);
  const resource: SettingsRead<Value> = {
    ...read,
    subscribe(this: void, listener: () => void) {
      const unsubscribe = read.subscribe(listener);
      reads.set(key, resource);
      return () => {
        unsubscribe();
        trimReads(reads);
      };
    },
  };
  reads.set(key, resource);
  trimReads(reads, key);
  return resource;
}

const scopes = new WeakMap<object, { authority: object; coordinate: string; resources: Map<string, SettingsReadLifecycle> }>();
function scopedSettingsRead<Value>(client: object, authority: object, coordinate: string, options: ReadOptions): SettingsRead<Value> {
  const { name, invalidation } = options;
  if (options.shared) return sharedSettingsRead(client, { name, authority, coordinate }, invalidation);
  let scope = scopes.get(client);
  if (scope === undefined || scope.authority !== authority || scope.coordinate !== coordinate) {
    if (scope !== undefined) for (const resource of scope.resources.values()) resource.reset();
    scope = { authority, coordinate, resources: new Map() };
    scopes.set(client, scope);
  }
  let resource = scope.resources.get(name) as SettingsRead<Value> | undefined;
  if (resource === undefined) resource = createSettingsRead<Value>(name === "editor" ? "defer" : invalidation);
  scope.resources.delete(name);
  scope.resources.set(name, resource);
  trimReads(scope.resources, name);
  return resource;
}
export function settingsReadResource<Value>(client: object, authority: object, coordinate: string, name: string): SettingsRead<Value> {
  return scopedSettingsRead(client, authority, coordinate, { name });
}
function invalidateReads<Key>(reads: Map<Key, SettingsReadLifecycle> | undefined) {
  if (!reads) return;
  for (const [key, resource] of [...reads]) {
    if (resource.idle()) {
      resource.reset();
      reads.delete(key);
    } else resource.invalidate();
  }
}
onKeptResultsDropped(client => {
  invalidateReads(scopes.get(client)?.resources);
  invalidateReads(sharedReads.get(client));
});
export function clearSettingsReads(client: object): void {
  const scope = scopes.get(client);
  if (scope !== undefined) for (const resource of scope.resources.values()) resource.reset();
  scopes.delete(client);
  for (const resource of sharedReads.get(client)?.values() ?? []) resource.reset();
  sharedReads.delete(client);
}

type ReadScope = Omit<ReadOptions, "name"> & { actorId?: string; descriptorFingerprint?: string };

function readCoordinate(binding: ReturnType<typeof useDashboardCommandBinding>, input?: ReadScope) {
  return canonicalJsonStringify([input?.actorId ?? binding?.scope.actorId ?? null,
    input?.descriptorFingerprint ?? binding?.authority.epoch.bootstrap.descriptorHash ?? null]);
}

export function useSettingsRead<Value>(client: object, name: string, input?: ReadScope): SettingsRead<Value> {
  const binding = useDashboardCommandBinding();
  const authority = binding?.authority.epoch ?? client;
  const coordinate = readCoordinate(binding, input);
  const { invalidation, shared } = input ?? {};
  const resource = useMemo(() => scopedSettingsRead<Value>(client, authority, coordinate, { name, invalidation, shared }), [client, authority, coordinate, name, invalidation, shared]);
  const previous = useRef({ client, resource });
  if (previous.current.resource !== resource) {
    if (shared) {
      if (resource.idle()) resource.reset();
    } else {
      previous.current.resource.reset();
      if (previous.current.client !== client) scopes.delete(previous.current.client);
    }
    previous.current = { client, resource };
  }
  return resource;
}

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

export function createSettingsRead<Value>(invalidation?: SettingsReadInvalidation) {
  let snapshot: RetainedRead<Value> = { state: "idle" };
  let pending: Promise<Value> | undefined;
  let sequence = 0, stale = 0;
  let last: { read: (signal: AbortSignal) => Promise<Value>; code: ErrorCatalogCode; milliseconds: number; signal?: AbortSignal } | undefined;
  const listeners = new Set<() => void>();
  const supersede = (): void => { sequence += 1; pending = undefined; snapshot = snapshot.value === undefined ? { state: "idle" } : { state: "loaded", value: snapshot.value }; };
  const publish = (next: RetainedRead<Value>): void => { snapshot = next; for (const listener of listeners) listener(); };
  const startRead = (reader: (signal: AbortSignal) => Promise<Value>, code: ErrorCatalogCode, milliseconds = SETTINGS_READ_DEADLINE_MS, signal?: AbortSignal): Promise<Value> => {
    if (signal?.aborted) return Promise.reject(new SettingsReadSuperseded());
    last = { read: reader, code, milliseconds, ...(signal === undefined ? {} : { signal }) };
    if (pending !== undefined) return pending;
    const started = ++sequence;
    const previous = beforeRead(snapshot);
    const cancel = () => {
      if (started !== sequence || snapshot.state !== "loading") return;
      supersede(); publish(previous);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    publish(readingWith<Value>(previous, snapshot.state === "loading" && snapshot.refusal !== undefined));
    const reading = readWithDeadline(reader, code, milliseconds, signal).then(value => {
      if (started !== sequence) throw new SettingsReadSuperseded();
      publish({ state: "loaded", value });
      return value;
    }, (error: unknown) => {
      if (started !== sequence || signal?.aborted === true) throw new SettingsReadSuperseded();
      publish({ state: "failed", value: snapshot.value, error });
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
      void startRead(last.read, last.code, last.milliseconds, last.signal).catch(() => snapshot);
    },
  };
}
export type SettingsRead<Value> = ReturnType<typeof createSettingsRead<Value>>;
export const SETTINGS_READS_LIMIT = 16;
type SettingsReadLifecycle = Pick<SettingsRead<unknown>, "idle" | "invalidate" | "reset">;
type ReadIdentity = { authority: object; coordinate: string; name: string };
type ReadScope = { authority: object; coordinate: string; resources: Map<string | ReadIdentity, SettingsReadLifecycle> };
type ReadOptions = { name: string; invalidation?: SettingsReadInvalidation; shared?: boolean };
const scopes = new WeakMap<object, ReadScope>();

function changeScope(client: object, authority: object, coordinate: string) {
  const previous = scopes.get(client);
  if (previous?.authority === authority && previous.coordinate === coordinate) return previous;
  const scope: ReadScope = { authority, coordinate, resources: new Map() };
  for (const [key, resource] of previous?.resources ?? []) {
    if (typeof key !== "string" && !resource.idle()) scope.resources.set(key, resource);
    else resource.reset();
  }
  scopes.set(client, scope);
  return scope;
}

function scopedSettingsRead<Value>(client: object, authority: object, coordinate: string, options: ReadOptions): SettingsRead<Value> {
  const { name, invalidation } = options;
  const scope = changeScope(client, authority, coordinate);
  const key = options.shared ? [...scope.resources.keys()].find(held =>
    typeof held !== "string" && held.name === name && held.authority === authority && held.coordinate === coordinate)
    ?? { name, authority, coordinate } : name;
  let resource = scope.resources.get(key) as SettingsRead<Value> | undefined;
  if (resource === undefined) resource = createSettingsRead<Value>(invalidation);
  scope.resources.delete(key);
  scope.resources.set(key, resource);
  for (const [oldest, held] of scope.resources) {
    if (scope.resources.size <= SETTINGS_READS_LIMIT) break;
    if (oldest === key || !held.idle()) continue;
    held.reset();
    scope.resources.delete(oldest);
  }
  return resource;
}
export function settingsReadResource<Value>(client: object, authority: object, coordinate: string, name: string): SettingsRead<Value> {
  return scopedSettingsRead(client, authority, coordinate, { name });
}
function invalidateSettingsReads(client: object): void {
  const scope = scopes.get(client);
  if (scope === undefined) return;
  for (const [name, resource] of [...scope.resources]) {
    if (!resource.idle()) { resource.invalidate(); continue; }
    resource.reset();
    scope.resources.delete(name);
  }
}
onKeptResultsDropped(invalidateSettingsReads);
export function clearSettingsReads(client: object): void {
  const scope = scopes.get(client);
  if (scope !== undefined) for (const resource of scope.resources.values()) resource.reset();
  scopes.delete(client);
}
function detachSettingsReads(client: object) {
  const scope = scopes.get(client);
  if (!scope) return;
  for (const [key, resource] of scope.resources) {
    if (typeof key === "string" || resource.idle()) scope.resources.delete(key);
  }
  if (!scope.resources.size) scopes.delete(client);
}

export function useSettingsRead<Value>(client: object, name: string, input?: Omit<ReadOptions, "name"> & { actorId?: string; descriptorFingerprint?: string }): SettingsRead<Value> {
  const binding = useDashboardCommandBinding();
  const authority = binding?.authority.epoch ?? client;
  const coordinate = canonicalJsonStringify([input?.actorId ?? binding?.scope.actorId ?? null,
    input?.descriptorFingerprint ?? binding?.authority.epoch.bootstrap.descriptorHash ?? null]);
  const { invalidation, shared } = input ?? {};
  const resource = useMemo(() => scopedSettingsRead<Value>(client, authority, coordinate, { name, invalidation, shared }), [client, authority, coordinate, name, invalidation, shared]);
  const previous = useRef({ client, resource });
  if (previous.current.resource !== resource) {
    if (shared) {
      if (resource.idle()) resource.reset();
    } else {
      previous.current.resource.reset();
      if (previous.current.client !== client) detachSettingsReads(previous.current.client);
    }
    previous.current = { client, resource };
  }
  return resource;
}

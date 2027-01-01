import { useMemo, useRef } from "react";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { useDashboardCommandBinding } from "./client-context-model.js";
import { onKeptResultsDropped } from "./async-resource.js";
import { createSettingsRead, type SettingsRead, type SettingsReadInvalidation } from "./settings-read-resource.js";

export { createSettingsRead, SettingsReadSuperseded, type RetainedRead, type SettingsRead, type SettingsReadInvalidation } from "./settings-read-resource.js";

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

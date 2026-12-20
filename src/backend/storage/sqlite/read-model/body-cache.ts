import type { ViewKey } from "./model-protocol.js";

interface Replacement<Value> {
  readonly key: ViewKey;
  readonly value: Value;
  readonly pinned: boolean;
}

const MODEL_BODY_LIMIT = 64 * 1024 * 1024;

type Reservations = ReadonlyMap<ViewKey, { readonly size: number; readonly pinned: boolean }>;

function retainedBytes(entries: Reservations, pinned: number, replaced: ReadonlySet<ViewKey>): number {
  for (const key of replaced) {
    const held = entries.get(key);
    if (held?.pinned) pinned -= held.size;
  }
  return pinned;
}

function* pinnedEntries(entries: Reservations) {
  for (const [key, held] of entries) if (held.pinned) yield { key, size: held.size };
}

export function createModelBodyCache<Value extends { readonly body: string }>(limit = MODEL_BODY_LIMIT) {
  const entries = new Map<ViewKey, { readonly value: Value; readonly size: number; readonly pinned: boolean }>();
  let bytes = 0, pinnedBytes = 0;
  const remove = (key: ViewKey) => {
    const held = entries.get(key);
    if (held === undefined) return;
    bytes -= held.size;
    entries.delete(key);
  };
  return {
    remainingAfter: (replaced: ReadonlySet<ViewKey>) => limit - retainedBytes(entries, pinnedBytes, replaced),
    pins: () => pinnedEntries(entries),
    isPinned: (key: ViewKey) => entries.get(key)?.pinned === true,
    get(key: ViewKey): Value | undefined {
      const held = entries.get(key);
      if (held === undefined) return undefined;
      entries.delete(key);
      entries.set(key, held);
      return held.value;
    },
    apply(removed: Iterable<ViewKey>, views: readonly Replacement<Value>[]): ViewKey[] {
      const next = new Map(views.map(({ key, value, pinned }) => [key, { value, pinned, size: Buffer.byteLength(value.body) }]));
      const obsolete = new Set([...removed, ...next.keys()]);
      let total = retainedBytes(entries, pinnedBytes, obsolete);
      for (const held of next.values()) if (held.pinned) total += held.size;
      if (total > limit) throw new Error("dashboard-read-model-pinned-body-limit");
      for (const key of obsolete) remove(key);
      for (const [key, held] of next) {
        entries.set(key, held);
        bytes += held.size;
      }
      pinnedBytes = total;
      const evicted: ViewKey[] = [];
      for (const [candidate, held] of entries) {
        if (bytes <= limit) break;
        if (held.pinned) continue;
        evicted.push(candidate);
        remove(candidate);
      }
      return evicted;
    },
    clear() { entries.clear(); bytes = 0; pinnedBytes = 0; },
  };
}

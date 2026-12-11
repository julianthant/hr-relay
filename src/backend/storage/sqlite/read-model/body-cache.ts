import type { ViewKey } from "./model-protocol.js";

export const MODEL_BODY_LIMIT = 64 * 1024 * 1024;

export function createModelBodyCache<Value extends { readonly body: string }>(limit = MODEL_BODY_LIMIT) {
  const entries = new Map<ViewKey, { readonly value: Value; readonly size: number; readonly pinned: boolean }>();
  let bytes = 0, pinnedBytes = 0;
  const remove = (key: ViewKey) => {
    const held = entries.get(key);
    if (held === undefined) return;
    bytes -= held.size;
    if (held.pinned) pinnedBytes -= held.size;
    entries.delete(key);
  };
  return {
    get(key: ViewKey): Value | undefined {
      const held = entries.get(key);
      if (held === undefined) return undefined;
      entries.delete(key);
      entries.set(key, held);
      return held.value;
    },
    set(key: ViewKey, value: Value, pinned: boolean): ViewKey[] {
      const size = Buffer.byteLength(value.body);
      const previous = entries.get(key);
      if (pinned && pinnedBytes - (previous?.pinned ? previous.size : 0) + size > limit) throw new Error("dashboard-read-model-pinned-body-limit");
      remove(key);
      entries.set(key, { value, size, pinned });
      bytes += size;
      if (pinned) pinnedBytes += size;
      const evicted: ViewKey[] = [];
      for (const [candidate, held] of entries) {
        if (bytes <= limit) break;
        if (held.pinned) continue;
        evicted.push(candidate);
        remove(candidate);
      }
      return evicted;
    },
    remove,
    clear() { entries.clear(); bytes = 0; pinnedBytes = 0; },
  };
}

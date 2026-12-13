import { z } from 'zod';
import type { AssistantRunWatchEvent } from '../../../models/dashboard/assistant.js';

const WATCH_SEEN_KEY = 'relay-assistant-watch-seen:';

type WatchReceiver = (events: readonly AssistantRunWatchEvent[]) => void;

function readSeen(seenKey: string): Set<string> | undefined {
  try {
    const stored = localStorage.getItem(seenKey);
    return stored === null ? undefined : new Set(z.array(z.string()).parse(JSON.parse(stored)));
  } catch { return; }
}

function saveSeen(seenKey: string, seen: ReadonlySet<string>): void {
  try { localStorage.setItem(seenKey, JSON.stringify([...seen])); } catch { return; }
}

export function createHistoryWatch(profileId: string) {
  const seenKey = WATCH_SEEN_KEY + profileId;
  let seen = readSeen(seenKey);
  let fresh: AssistantRunWatchEvent[] = [];
  let watcher: WatchReceiver | undefined;
  const deliver = (receive: WatchReceiver | undefined) => {
    if (receive === undefined || fresh.length === 0) return;
    const batch = fresh;
    fresh = [];
    receive(batch);
  };
  return {
    announce(events: readonly AssistantRunWatchEvent[] = []): void {
      const shown = seen;
      if (shown !== undefined) fresh.push(...events.filter(event => !shown.has(event.id) && !fresh.some(held => held.id === event.id)));
      seen = new Set(events.map(event => event.id));
      saveSeen(seenKey, seen);
      deliver(watcher);
    },
    onWatch(this: void, receive: WatchReceiver): () => void {
      watcher = receive;
      deliver(receive);
      return () => { if (watcher === receive) watcher = undefined; };
    },
  };
}

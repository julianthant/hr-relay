import { runClaim } from "../../../../models/run/record.js";
import type { ModelEntities, readModelChanges } from "./model-entities.js";
import type { ModelRequest, NotificationKey, ViewKey } from "./model-protocol.js";
import type { Replica } from "./model-replica.js";
import { readsChanged } from "./recorded-reads.js";

export function runKey(key: ViewKey): string | undefined {
  return key.startsWith("run-detail:") || key.startsWith("run-panel:") ? key.slice(key.indexOf(":") + 1) : undefined;
}

export function notificationKey(key: ViewKey): key is NotificationKey {
  return key === "notifications" || key.startsWith("notification-");
}

export function addActiveViews(dirty: Set<ViewKey>, id: string): void {
  dirty.add(`run-detail:${id}`);
  dirty.add(`run-panel:${id}`);
}

export function invalidateRuns(replica: Replica): void {
  for (const key of replica.observed) if (runKey(key) !== undefined) replica.dirty.add(key);
}

export function discardView(replica: Replica, model: ModelEntities, key: ViewKey): boolean {
  if (replica.opened.has(key)) return false;
  if (replica.releasing.has(key) && !replica.observed.has(key)) return true;
  if (key.startsWith("startup:") || key.startsWith("notification-publication:")) return true;
  const id = runKey(key);
  if (id === undefined || !replica.dirty.has(key)) return false;
  const run = model.runs.get(id)?.run;
  return run === undefined || runClaim(run) === undefined;
}

export function trackOpens(replica: Replica, message: Extract<ModelRequest, { kind: "model-open" | "model-release" }>) {
  const { key } = message;
  const opens = replica.opened.get(key) ?? new Set<number>();
  if (message.kind === "model-open") {
    if (runKey(key) !== undefined) {
      if (opens.size === 0) replica.fresh.add(key);
      const held = replica.bodies.get(key);
      if (message.minimumPosition !== undefined && held !== undefined && held.bodySeq < message.minimumPosition) replica.dirty.add(key);
    }
    opens.add(message.reopen ?? message.request);
    replica.opened.set(key, opens);
    replica.releasing.delete(key);
  } else {
    if (!opens.delete(message.openId)) return;
    if (opens.size === 0) {
      replica.opened.delete(key);
      replica.fresh.delete(key);
    }
    if (key.startsWith("queue-day:") && !replica.dirty.has(key)) replica.releasing.add(key);
  }
  replica.repin.add(key);
}

export function nextViews(replica: Replica, model: ModelEntities) {
  const { dirty, fresh, repin } = replica;
  const waiting = [...new Set([...dirty, ...repin])];
  const opened = waiting.filter(key => fresh.has(key)), others = waiting.filter(key => !fresh.has(key));
  const alone = opened.length > 0 && !replica.yielding;
  const needsRender = (key: ViewKey) => !discardView(replica, model, key) && (runKey(key) === undefined || dirty.has(key));
  return { alone, now: [...opened, ...others.filter(key => !alone || !needsRender(key))], later: alone ? others.filter(needsRender) : [] };
}

export function invalidateObservedViews(replica: Replica, model: ModelEntities, changed: ReturnType<typeof readModelChanges>): void {
  const { notifications, observed, dirty } = replica;
  notifications?.update(model, changed);
  for (const key of observed) {
    const reads = replica.reads.get(key);
    if (!reads) throw new Error("dashboard-model-view-reads-missing");
    if (!readsChanged(reads, changed)) continue;
    replica.releasing.delete(key);
    dirty.add(key);
  }
  if ([...dirty].some(notificationKey)) {
    for (const key of observed) if (notificationKey(key)) dirty.add(key);
  }
}

import { runClaim } from "../../../../models/run/record.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import type { ModelEntities, readModelChanges } from "./model-entities.js";
import type { NotificationKey, ViewKey } from "./model-protocol.js";
import type { Replica } from "./model-replica.js";
import { runChanged, type RunReads } from "./run-views.js";

export function runKey(key: ViewKey): string | undefined {
  return key.startsWith("run-detail:") || key.startsWith("run-panel:") ? key.slice(key.indexOf(":") + 1) : undefined;
}

export function notificationKey(key: ViewKey): key is NotificationKey {
  return key === "notifications" || key.startsWith("notification-");
}

function invalidated(key: ViewKey, changed: ReturnType<typeof readModelChanges>, entities: ModelEntities, reads: RunReads | undefined): boolean {
  const { tables } = changed;
  if (key === "lifecycle") return changed.lifecycleChanged;
  if (key.startsWith("startup:")) return changed.changed.size > 0;
  const id = runKey(key);
  if (id !== undefined) return runChanged(reads, changed);
  const day = key.slice("queue-day:".length);
  for (const [runId, next] of changed.changed) {
    const previous = entities.runs.get(runId);
    if ([previous, next].some(entity => entity !== undefined && searchPartitionDay(new Date(entity.run.envelope.enqueuedAt)) === day)) return true;
  }
  return tables.has("worker_slots") || tables.has("worker_pools") || tables.has("run_batches") || tables.has("auth_leases");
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
  if (key.startsWith("startup:") || key.startsWith("notification-publication:")) return true;
  const id = runKey(key);
  if (id === undefined || !replica.dirty.has(key)) return false;
  const run = model.runs.get(id)?.run;
  return run === undefined || runClaim(run) === undefined;
}

export function trackOpens({ opened, fresh, repin }: Replica, key: ViewKey, change: 1 | -1): void {
  const count = opened.get(key) ?? 0;
  if (count === 0 && change === 1 && runKey(key) !== undefined) fresh.add(key);
  if (count + change > 0) opened.set(key, count + change);
  else {
    opened.delete(key);
    fresh.delete(key);
  }
  repin.add(key);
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
  const noticesChanged = notifications?.update(model, changed);
  for (const key of observed) if (notificationKey(key) ? noticesChanged : invalidated(key, changed, model, replica.reads.get(key))) dirty.add(key);
}

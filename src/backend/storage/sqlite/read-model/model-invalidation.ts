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
  if (key === "lifecycle") return changed.changed.size > 0 || tables.has("auth_leases") || tables.has("worker_pools") || tables.has("worker_slots") || tables.has("run_batches");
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

export function invalidateObservedViews(replica: Replica, model: ModelEntities, changed: ReturnType<typeof readModelChanges>): void {
  const { notifications, observed, dirty } = replica;
  const noticesChanged = notifications?.update(model, changed);
  for (const key of observed) if (notificationKey(key) ? noticesChanged : invalidated(key, changed, model, replica.reads.get(key))) dirty.add(key);
}

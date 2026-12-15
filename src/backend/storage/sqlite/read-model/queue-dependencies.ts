import { isDeepStrictEqual } from "node:util";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { ChangeEntry } from "../authority-change-log.js";
import type { ModelEntities, readModelChanges } from "./model-entities.js";

const shared = new Set(["worker_slots", "worker_pools", "run_batches", "auth_leases",
  "dryrun_results", "settings", "settings_snapshots", "ocr_source_uploads"]);
const enrichment = new Set(["gate_results", "write_attempts", "ocr_review_revisions", "ocr_approved_snapshots", "run_delegations"]);

function membershipChanged(before: RunRecord | undefined, after: RunRecord | undefined): boolean {
  return before?.envelope.enqueuedAt !== after?.envelope.enqueuedAt
    || before?.envelope.parent?.runId !== after?.envelope.parent?.runId;
}

function heartbeatOnly(before: RunRecord | undefined, after: RunRecord | undefined): boolean {
  if (before === undefined || after === undefined || !("heartbeatAt" in before.lifecycle) || !("heartbeatAt" in after.lifecycle)) return false;
  return before.lifecycle.heartbeatAt !== after.lifecycle.heartbeatAt && isDeepStrictEqual(after, {
    ...before, version: after.version, updatedAt: after.updatedAt, lifecycle: { ...before.lifecycle, heartbeatAt: after.lifecycle.heartbeatAt },
  });
}

function markRun(keys: Set<string>, run: RunRecord, membership: boolean, heartbeat: boolean) {
  const { envelope } = run;
  const day = searchPartitionDay(new Date(envelope.enqueuedAt));
  keys.add(`day:${day}`);
  keys.add(`row:${envelope.runId}`);
  if (membership) keys.add(`month:${day.slice(0, 7)}`);
  if (heartbeat) return;
  keys.add(`run:${envelope.runId}`);
  keys.add(`item:${JSON.stringify([envelope.workflow, envelope.itemId])}`);
  if (envelope.parent !== undefined) keys.add(`run:${envelope.parent.runId}`);
}

function journalChange(entry: ChangeEntry) {
  return entry.table === "commands" || (entry.table === "run_references"
    && (entry.rowKey[1] === "commands" || entry.rowKey[1] === "command_audits"));
}

function markEnrichment(keys: Set<string>, entry: ChangeEntry) {
  if (shared.has(entry.table)) keys.add("shared");
  if (journalChange(entry)) {
    for (const key of entry.keys) if (key.startsWith("run:")) keys.add(key);
  }
  if (entry.table === "run_state_facts") for (const key of entry.keys) keys.add(key);
  if (!enrichment.has(entry.table)) return;
  const runs = entry.keys.filter(key => key.startsWith("run:"));
  if (runs.length === 0) keys.add("shared");
  for (const key of runs) keys.add(key);
}

export function queueChanges(model: ModelEntities, changes: ReturnType<typeof readModelChanges>, entries: readonly ChangeEntry[]) {
  const keys = new Set<string>();
  if (changes.globals.application.admission !== model.globals.application.admission) keys.add("shared");
  for (const entry of entries) markEnrichment(keys, entry);
  for (const [id, entity] of changes.changed) {
    const before = model.runs.get(id)?.run, after = entity?.run;
    const membership = membershipChanged(before, after);
    const families = changes.familiesByRun.get(id);
    const heartbeat = families?.size === 1 && families.has("run") && heartbeatOnly(before, after);
    if (before !== undefined) markRun(keys, before, membership, heartbeat);
    if (after !== undefined) markRun(keys, after, membership, heartbeat);
    if (!heartbeat) keys.add(`run:${id}`);
  }
  return keys;
}

export function queueInvalidated(key: string, changes: ReadonlySet<string>, dependencies?: ReadonlySet<string>) {
  const day = key.slice("queue-day:".length, "queue-day:".length + 10);
  if (changes.has("shared") || changes.has(`day:${day}`)) return true;
  if (!key.endsWith(":rows") && changes.has(`month:${day.slice(0, 7)}`)) return true;
  for (const change of changes) if (dependencies?.has(change)) return true;
  return false;
}

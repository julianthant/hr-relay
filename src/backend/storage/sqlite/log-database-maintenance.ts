import { TimelineEventRecordSchema, timelineAppendContent } from "../../../models/events/timeline.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { logAppendError, type LogMutation } from "../events/log-mutations.js";
import { assertPredecessorLogParity } from "./timeline-repository.js";
import { backupReadOnlyDatabase, createReadonlyAuthoritySnapshot } from "./readonly-authority-snapshot.js";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { inTransaction, LogPositionSchema } from "./log-database-reconcile.js";
import { bindingSchema, dashboard, openLogDatabases, openSidecar, timeline, validateFile, type Sidecar } from "./profile-local-databases.js";

/** The predecessor's log rows, copied once into the log files and proved there before migration 57 drops them from `state.db`. */
export function adoptPredecessorLogs(state: DatabaseSync, root: string): void {
  const binding = bindingSchema.parse(state.prepare("SELECT installation_id,profile_id FROM database_states WHERE id=1").get());
  const sidecars: Sidecar[] = [];
  try {
    sidecars.push(openSidecar(root, timeline, binding), openSidecar(root, dashboard, binding));
    for (const sidecar of sidecars) {
      const isTimeline = sidecar.table === "timeline_events";
      const source = isTimeline ? "SELECT * FROM main.timeline_events WHERE kind<>'operation-confirmed' ORDER BY cursor"
        : "SELECT * FROM main.debug_events ORDER BY cursor";
      const sequence = LogPositionSchema.parse(state.prepare("SELECT coalesce((SELECT seq FROM main.sqlite_sequence WHERE name=?),0) AS cursor")
        .get(sidecar.table)).cursor;
      inTransaction(sidecar.db, "BEGIN IMMEDIATE", () => {
        const cursorOffset = isTimeline ? LogPositionSchema.parse(sidecar.db.prepare(
          "SELECT history_through AS cursor FROM log_position WHERE id=1").get()).cursor : 0;
        for (const raw of state.prepare(source).iterate()) {
          const record = sidecar.read(raw);
          const mirrored = sidecar.byId.get(record.eventId);
          if (mirrored !== undefined) {
            const existing = sidecar.read(mirrored);
            if (existing.cursor <= cursorOffset || timelineAppendContent(existing) !== timelineAppendContent(record)) throw new Error("log-database-migration-mismatch");
            continue;
          }
          const stored = TimelineEventRecordSchema.parse({ ...record, cursor: record.cursor + cursorOffset });
          sidecar.append(stored, canonicalJsonStringify(stored));
        }
        // Reconcile replaces the old archive prefix on startup and moves the native suffix above the new archive.
        sidecar.advance.run(sequence + cursorOffset);
      });
    }
    const [timelineLog, dashboardLog] = sidecars;
    if (timelineLog === undefined || dashboardLog === undefined) throw new Error("log-database-open-failed");
    assertPredecessorLogParity(state, { timeline: timelineLog.db, dashboard: dashboardLog.db });
  } finally {
    for (const sidecar of sidecars) sidecar.db.close();
  }
}

/** Profile onboarding logs before any log writer runs, so its rows go straight to the log files once state is closed. */
export function applyProfileOnboardingLogs(statePath: string, root: string, mutations: readonly LogMutation[]): void {
  if (mutations.length === 0) return;
  const logs = openLogDatabases(statePath, root);
  try {
    const { results } = logs.apply(mutations);
    for (const [index, mutation] of mutations.entries()) {
      if (mutation.kind !== "append") continue;
      const result = results[index];
      if (result === undefined) throw new Error("log-writer-row-outcome-missing");
      const error = logAppendError(result);
      if (error !== undefined) throw error;
    }
  }
  finally { logs.close(); }
}

/**
 * Step one of a backup's log files: copies the live logs while the backup holds its snapshot boundary. Sealing the copies against the
 * paired state snapshot leaves archived history to the restore.
 */
export async function copyLiveLogDatabases(liveRoot: string, destination: string): Promise<void> {
  for (const spec of [timeline, dashboard]) {
    const live = join(liveRoot, spec.file);
    if (!validateFile(live, false)) continue;
    const target = join(destination, spec.file);
    closeSync(openSync(target, "wx", 0o600));
    await backupReadOnlyDatabase(live, target, 5000);
  }
}

/**
 * Step two, against the paired state snapshot: the writer appends only for runs state holds and run deletions
 * leave tombstones, so every copied run row has its run or a tombstone in the snapshot; any other row refuses the pair.
 */
export function sealBackupLogDatabases(statePath: string, destination: string): void {
  const snapshot = createReadonlyAuthoritySnapshot(statePath);
  try {
    const logs = openLogDatabases(snapshot.path, destination);
    try {
      logs.reconcile();
      logs.assertBackupBoundary();
    } finally { logs.close(); }
  } finally { snapshot.dispose(); }
}

export function restoreLogDatabases(statePath: string, root: string): void {
  const snapshot = createReadonlyAuthoritySnapshot(statePath);
  try {
    const logs = openLogDatabases(snapshot.path, root);
    try { logs.reconcile(true); }
    finally { logs.close(); }
  } finally { snapshot.dispose(); }
}

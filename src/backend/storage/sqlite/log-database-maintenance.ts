import { TimelineEventRecordSchema, timelineAppendContent } from "../../../models/events/timeline.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { LogMutation } from "../events/log-mutations.js";
import { assertPredecessorLogParity } from "./timeline-repository.js";
import { fileStatus } from "../file-identity.js";
import { backupReadOnlyDatabase, createReadonlyAuthoritySnapshot, openReadOnlyDatabase } from "./readonly-authority-snapshot.js";
import { historyArchivePath } from "./isolated-history-store.js";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { inTransaction, LogPositionSchema } from "./log-database-reconcile.js";
import { bindingSchema, dashboard, openLogDatabases, openSidecar, timeline, validateFile, type Sidecar } from "./profile-local-databases.js";

/** The predecessor's log rows, copied once into the log files and proved there before migration 57 drops them from `state.db`. */
export function adoptPredecessorLogs(state: DatabaseSync, root: string): void {
  const binding = bindingSchema.parse(state.prepare("SELECT installation_id,profile_id FROM database_states WHERE id=1").get());
  const archivePath = historyArchivePath(root);
  let offset = 0;
  if (fileStatus(archivePath, true) !== undefined) {
    using archive = openReadOnlyDatabase(archivePath, 5000);
    offset = LogPositionSchema.parse(archive.prepare("SELECT coalesce(max(cursor),0) AS cursor FROM timeline_events").get()).cursor;
  }
  const sidecars: Sidecar[] = [];
  try {
    sidecars.push(openSidecar(root, timeline, binding), openSidecar(root, dashboard, binding));
    for (const sidecar of sidecars) {
      const isTimeline = sidecar.table === "timeline_events";
      const cursorOffset = isTimeline ? offset : 0;
      const source = isTimeline ? "SELECT * FROM main.timeline_events WHERE kind<>'operation-confirmed' ORDER BY cursor"
        : "SELECT * FROM main.debug_events ORDER BY cursor";
      const sequence = LogPositionSchema.parse(state.prepare("SELECT coalesce((SELECT seq FROM main.sqlite_sequence WHERE name=?),0) AS cursor")
        .get(sidecar.table)).cursor;
      inTransaction(sidecar.db, "BEGIN IMMEDIATE", () => {
        for (const raw of state.prepare(source).iterate()) {
          const record = sidecar.read(raw);
          const mirrored = sidecar.byId.get(record.eventId);
          if (mirrored !== undefined) {
            if (timelineAppendContent(sidecar.read(mirrored)) !== timelineAppendContent(record)) throw new Error("log-database-migration-mismatch");
            continue;
          }
          const stored = TimelineEventRecordSchema.parse({ ...record, cursor: record.cursor + cursorOffset });
          sidecar.append(stored, canonicalJsonStringify(stored));
        }
        sidecar.advance.run(sequence + cursorOffset);
        if (isTimeline) sidecar.db.prepare("UPDATE log_position SET history_through=? WHERE id=1").run(offset);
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
  try { logs.apply(mutations); }
  finally { logs.close(); }
}

/**
 * Step one of a backup's log files: consistent copies of the live ones, taken before the state snapshot, since `state.db` no
 * longer holds notes, spans or debug rows. Sealing them against that snapshot leaves archived history to the restore.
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
 * Step two, against the state snapshot taken after the copies: the writer appends only for runs state holds and run deletions
 * leave tombstones, so every copied run row has its run or a tombstone in the snapshot; any other row refuses the pair.
 */
export function sealBackupLogDatabases(statePath: string, destination: string): void {
  const snapshot = createReadonlyAuthoritySnapshot(statePath);
  try {
    const logs = openLogDatabases(snapshot.path, destination);
    try {
      logs.reconcile();
      logs.assertRunOwners();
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

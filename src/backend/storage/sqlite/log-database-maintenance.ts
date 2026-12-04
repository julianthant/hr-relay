import { timelineAppendContent, type TimelineEventRecord } from "../../../models/events/timeline.js";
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
    sidecars.push(openSidecar(root, timeline, binding, "migrate"));
    sidecars.push(openSidecar(root, dashboard, binding, "migrate"));
    for (const sidecar of sidecars) {
      const isTimeline = sidecar.table === "timeline_events";
      const source = isTimeline ? "SELECT * FROM main.timeline_events WHERE kind<>'operation-confirmed' ORDER BY cursor"
        : "SELECT * FROM main.debug_events ORDER BY cursor";
      const sequence = LogPositionSchema.parse(state.prepare("SELECT coalesce((SELECT seq FROM main.sqlite_sequence WHERE name=?),0) AS cursor")
        .get(sidecar.table)).cursor;
      inTransaction(sidecar.db, "BEGIN IMMEDIATE", () => {
        for (const raw of state.prepare(source).iterate()) {
          const record = sidecar.read(raw);
          const mirrored = sidecar.byId.get(record.eventId);
          if (mirrored !== undefined && timelineAppendContent(sidecar.read(mirrored)) !== timelineAppendContent(record)) {
            throw new Error("log-database-migration-mismatch");
          }
        }
        // The predecessor state owns the native rows. Startup mirrors the current archive separately.
        sidecar.clear.run();
        if (isTimeline) sidecar.db.exec("UPDATE log_position SET history='',history_through=0 WHERE id=1");
        for (const raw of state.prepare(source).iterate()) sidecar.append(sidecar.read(raw), raw.payload_json);
        sidecar.advance.run(sequence);
      });
    }
    const [timelineLog, dashboardLog] = sidecars;
    if (timelineLog === undefined || dashboardLog === undefined) throw new Error("log-database-open-failed");
    assertPredecessorLogParity(state, { timeline: timelineLog.db, dashboard: dashboardLog.db });
  } finally {
    for (const sidecar of sidecars) sidecar.db.close();
  }
}

export function initializeLogDatabases(statePath: string, root: string): void {
  openLogDatabases(statePath, root, "initialize").close();
}

/** Under stopped custody, check each log append once its sidecar commits. */
export function applyStoppedLogAppends(statePath: string, root: string, mutations: readonly LogMutation[]): void {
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

/** Replays the persisted repair row under stopped custody and waits for the timeline file to commit it. */
export function copyStoppedSpanRoot(statePath: string, root: string, { cursor: _cursor, ...record }: TimelineEventRecord): void {
  applyStoppedLogAppends(statePath, root, [{ kind: "append", record }]);
}

/**
 * Step one of a backup's log files: copies the live logs while the backup holds its snapshot boundary. Sealing the copies against the
 * paired state snapshot leaves archived history to the restore.
 */
export async function copyLiveLogDatabases(liveRoot: string, destination: string, stopped = false): Promise<void> {
  using images = new DisposableStack();
  const sources = [timeline, dashboard].map(({ file }) => {
    const live = join(liveRoot, file);
    validateFile(live, true);
    // A SQLite read of a stopped WAL database can create new companions alongside the original.
    const image = stopped ? createReadonlyAuthoritySnapshot(live) : undefined;
    if (image !== undefined) images.defer(() => image.dispose());
    return { file, live, image };
  });
  for (const { file, live, image } of sources) {
    const target = join(destination, file);
    closeSync(openSync(target, "wx", 0o600));
    await backupReadOnlyDatabase(image?.path ?? live, target, 5000);
  }
  for (const { image } of sources) image?.assertUnchanged();
}

/**
 * Step two, against the paired state snapshot: the writer appends only for runs state holds and run deletions
 * leave tombstones, so every copied run row has its run or a tombstone in the snapshot; any other row refuses the pair.
 * A stopped copy replays state evidence as the next start would; a live copy refuses evidence still in transit.
 */
export function sealBackupLogDatabases(statePath: string, destination: string, mode: boolean | "stopped-upgrade"): void {
  const snapshot = createReadonlyAuthoritySnapshot(statePath);
  try {
    const logs = openLogDatabases(snapshot.path, destination, mode === "stopped-upgrade" ? mode : "existing");
    try {
      logs.reconcile(mode !== false);
      logs.assertBackupBoundary();
    } finally { logs.close(); }
  } finally { snapshot.dispose(); }
}

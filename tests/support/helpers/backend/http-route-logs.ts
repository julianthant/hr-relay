import { join } from "node:path";
import type { TimelineAppend } from "../../../../src/models/events/timeline.js";
import { openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { vi } from "vitest";
import * as logWriters from "../../../../src/backend/storage/events/log-writer.js";
import { openDashboardLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { captureLogs } from "../storage/captured-logs.js";

/** Debug events a fixture world reads: the harness database's published rows, or a composed dashboard's own log file. */
export type DebugRecords = () => readonly TimelineAppend[];

type LogOwner = Parameters<typeof captureLogs>[0] & Readonly<{ getMeta(): { installationId?: string | undefined; profileId?: string | undefined } }>;

const capturedDebug = new WeakMap<object, DebugRecords>();

/** Routes read run logs from timeline.db, as the dashboard's run-detail lane does, so rows the database publishes reach the log files too. */
export function openHarnessLogs(database: LogOwner, stateRoot: string) {
  const files = openLogDatabases(join(stateRoot, "state.db"), stateRoot);
  const logs = captureLogs(database, mutation => { files.apply([mutation]); });
  capturedDebug.set(database, logs.debug);
  const { installationId, profileId } = database.getMeta();
  if (installationId === undefined || profileId === undefined) throw new Error("harness-profile-unbound");
  const timelineLog = openTimelineLogReader(stateRoot, { installationId, profileId }, 1000);
  return { timelineLog, close: () => { logs.unbind(); timelineLog.close(); files.close(); } };
}

export function debugRecords(h: Readonly<{ database: object; debug?: DebugRecords }>): readonly TimelineAppend[] {
  const read = h.debug ?? capturedDebug.get(h.database);
  if (read === undefined) throw new Error("fixture debug source missing");
  return read();
}

/** Runs `compose`, keeping the log writer it starts: `flushLogs` waits for its committed rows, `debugRecords` reads them from dashboard.db. */
export async function composeWithLogWriter<T>(profile: Readonly<{ stateRoot: string; admission: Readonly<{ profileBinding: Parameters<typeof openDashboardLogReader>[1] }> }>, compose: () => Promise<T>) {
  const writerFactory = vi.spyOn(logWriters, "startLogWriter");
  const composed = await compose();
  const writerResult = writerFactory.mock.results[0]; writerFactory.mockRestore();
  if (writerResult?.type !== "return") throw new Error("composed log writer started");
  const flushLogs = (): Promise<void> => writerResult.value.flush();
  const debugRecords: DebugRecords = () => {
    const reader = openDashboardLogReader(profile.stateRoot, profile.admission.profileBinding, 500);
    try { return reader.page({ after: 0, limit: 500 }); } finally { reader.close(); }
  };
  return { composed, flushLogs, debugRecords };
}

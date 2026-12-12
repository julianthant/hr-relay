import type { createBoundProfileFixture } from "../../admission-fixture.js";
import type { AuthorityDatabase } from "../../synthetic-storage-admission.js";
import { openLogDatabases, openTimelineLogReader } from "../../../../../src/backend/storage/sqlite/profile-local-databases.js";
import type { TimelineEventRecord } from "../../../../../src/models/events/timeline.js";

export function bindLogs(database: AuthorityDatabase, profile: Awaited<ReturnType<typeof createBoundProfileFixture>>) {
  const { stateRoot } = profile;
  const { installationId, profileId } = database.getMeta();
  if (installationId === undefined || profileId === undefined) throw new Error("seeded-log-profile-unbound");
  const logFiles = openLogDatabases(profile.path, stateRoot);
  const logReader = openTimelineLogReader(stateRoot, { installationId, profileId }, 1000);
  const logListeners = new Set<(notes: readonly TimelineEventRecord[]) => void>();
  let logRevision = 0;
  const unbindLogs = database.bindLogPublisher(mutation => {
    const { notes } = logFiles.apply([mutation]);
    logRevision++;
    for (const listener of logListeners) queueMicrotask(() => listener(notes));
  });
  const logs = { ready: Promise.resolve(), committedRevision: () => logRevision,
    onTimelineCommitted: (listener: (notes: readonly TimelineEventRecord[]) => void) => {
      logListeners.add(listener);
      return () => { logListeners.delete(listener); };
    } };
  const timeline = Object.freeze({ ...database.authority.timelineEvents,
    withReadSnapshot: logReader.withReadSnapshot, page: logReader.page, highWaterMark: logReader.highWaterMark });
  return { logs, timeline, logFiles, logReader, unbindLogs };
}

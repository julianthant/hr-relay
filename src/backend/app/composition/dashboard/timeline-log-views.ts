import type { TimelineRepository } from "../../../../models/events/timeline.js";
import type { ProfileDatabaseBinding } from "../../../../models/profiles/profile.js";
import { openTimelineLogReader } from "../../../storage/sqlite/profile-local-databases.js";

/** state.db keeps only run evidence: the log presentation folds from the log files through background reads, from cursor 0 after each rebuild. */
export function foldOnlyTimeline(base: TimelineRepository): TimelineRepository {
  return { ...base, page: () => [], highWaterMark: () => 0 };
}

/** One read-only timeline.db connection for main-thread run detail, opened on first read because the writer thread creates the file. */
export function openMainThreadTimelineLog(base: TimelineRepository, stateRoot: string, binding: ProfileDatabaseBinding, onClose: (close: () => void) => void): TimelineRepository {
  let opened: ReturnType<typeof openTimelineLogReader> | undefined;
  const reader = () => opened ??= openTimelineLogReader(stateRoot, binding, 250);
  onClose(() => { opened?.close(); });
  return { ...base,
    page: (...args: Parameters<TimelineRepository["page"]>) => reader().page(...args),
    highWaterMark: () => reader().highWaterMark(),
    withReadSnapshot: <T>(read: () => T): T => reader().withReadSnapshot(read),
  };
}

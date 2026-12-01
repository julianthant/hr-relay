import { importLocalDebugLog } from "../../storage/events/local-debug-log.js";
import type { TimelineRepository } from "../../../models/events/timeline.js";

/** Boot diagnostics leave their files only once the parent's writer committed them; a worker without a writer keeps them. */
export function importBootDiagnostics(stateRoot: string, repository: TimelineRepository, channel: { flush(): Promise<void> } | undefined, fail: (error: unknown) => void): void {
  if (channel === undefined) return;
  importLocalDebugLog(stateRoot, repository, () => channel.flush()).catch((error: unknown) => {
    // A boot line written meanwhile keeps every file for the next import; its rows replay as exact retries.
    if (!(error instanceof Error && error.message === "boot-log-import-concurrent-write")) fail(error);
  });
}

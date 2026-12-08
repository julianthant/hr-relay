import { lifecycleCommandId, requireLifecycleApplied, resumeSystemPausedRuns, type RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { disposableProfileWorkspace, runtimeProfile } from "../../config/runtime-isolation.js";

export function assertDisposableReplayWorkspace(workspace: string | undefined): string {
  if (runtimeProfile !== "development" || disposableProfileWorkspace === undefined || workspace !== disposableProfileWorkspace) {
    throw new Error("copy-signin-disposable-replay-required");
  }
  return disposableProfileWorkspace;
}

export function prepareDashboardStartupQueue(
  workspace: string | undefined, database: AuthorityDatabase, lifecycle: Pick<RunRecordService, "pause" | "resumePaused">,
): void {
  if (workspace === undefined) return resumeSystemPausedRuns(database, lifecycle);
  assertDisposableReplayWorkspace(workspace);
  for (const run of database.authority.runs.listNonTerminal()) {
    if (run.lifecycle.state !== "queued" || run.pause?.state === "paused") continue;
    const { runId } = run.envelope;
    const held = requireLifecycleApplied(lifecycle.pause({
      commandId: lifecycleCommandId("disposable-replay-hold", { runId, version: run.version }),
      runId, expectedVersion: run.version,
    }));
    if (held.pause?.state !== "paused") throw new Error("copy-signin-queued-hold-unproved");
  }
}

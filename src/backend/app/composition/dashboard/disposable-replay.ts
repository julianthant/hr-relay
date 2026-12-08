import { lifecycleCommandId, requireLifecycleApplied, type RunRecordService } from "../../../runs/lifecycle/run-record-service.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import { disposableProfileWorkspace, runtimeProfile } from "../../config/runtime-isolation.js";

export function assertDisposableReplayWorkspace(workspace: string | undefined): string {
  if (runtimeProfile !== "development" || disposableProfileWorkspace === undefined || workspace !== disposableProfileWorkspace) {
    throw new Error("copy-signin-disposable-replay-required");
  }
  return disposableProfileWorkspace;
}

export function holdDisposableReplayQueue(
  workspace: string | undefined, database: AuthorityDatabase, lifecycle: Pick<RunRecordService, "pause">,
): void {
  if (workspace === undefined) return;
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

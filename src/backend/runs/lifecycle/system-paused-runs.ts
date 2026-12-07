import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { interruptTransition } from "../../../rules/runs/run-interrupt.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { captureDelegationResume } from "../../storage/sqlite/delegation-retry-lineage.js";
import { requireLifecycleApplied } from "./run-lifecycle-outcome.js";
import type { RunRecordService } from "./run-record-service.js";

function startupResumeCommandId(runId: string, pausedVersion: number) {
  return lifecycleCommandId("startup-resume", { runId, pausedVersion });
}

export function hasStartupResume(repositories: Pick<AuthorityRepositories, "lifecycleJournal">, run: RunRecord): boolean {
  const { envelope: { runId }, version } = run;
  const audit = repositories.lifecycleJournal.findRunResume(runId, version);
  return audit?.result.kind === "run" && audit.request.commandId === startupResumeCommandId(runId, audit.result.appliedVersion - 1);
}

export function resumeSystemPausedRuns(database: AuthorityDatabase, lifecycle: Pick<RunRecordService, "resumePaused">): void {
  database.withAuthorityTransaction(repositories => {
    for (const run of repositories.runs.listByPauseState("paused")) {
      const { pause, envelope: { runId }, version } = run;
      if (pause?.state !== "paused" || pause.origin === "operator" || interruptTransition(run, { kind: "resume" }).state === "refused") continue;
      if (repositories.writeIntents.listByRun(runId).some(intent => intent.status === "attempting" || intent.status === "parked")) continue;
      if (captureDelegationResume(repositories, runId)?.length !== 0) continue;
      requireLifecycleApplied(lifecycle.resumePaused({
        commandId: startupResumeCommandId(runId, version),
        runId, expectedVersion: version,
      }));
    }
  });
}

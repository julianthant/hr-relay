import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { interruptTransition } from "../../../rules/runs/run-interrupt.js";
import { systemClock } from "../../../rules/time/clock.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { captureDelegationResume } from "../../storage/sqlite/delegation-retry-lineage.js";
import { readWriteAudit, recordedFailure } from "../../storage/sqlite/write-answer-authority.js";
import { appendRecoveryNotification } from "./recovery-notification.js";
import { requireLifecycleApplied } from "./run-lifecycle-outcome.js";
import type { RunRecordService } from "./run-record-service.js";

function startupResumeCommandId(runId: string, pausedVersion: number) {
  return lifecycleCommandId("startup-resume", { runId, pausedVersion });
}

export function hasStartupResume(repositories: Pick<AuthorityRepositories, "lifecycleJournal">, runId: string, version: number): boolean {
  for (let audit = repositories.lifecycleJournal.findRunResume(runId, version); audit?.result.kind === "run";
    audit = repositories.lifecycleJournal.findRunResume(runId, audit.result.appliedVersion - 1)) {
    if (audit.request.commandId === startupResumeCommandId(runId, audit.result.appliedVersion - 1)) return true;
  }
  return false;
}

export function resumeSystemPausedRuns(database: Pick<AuthorityDatabase, "withAuthorityTransaction">, lifecycle: Pick<RunRecordService, "resumePaused">): void {
  database.withAuthorityTransaction(repositories => {
    for (const run of repositories.runs.listByPauseState("paused")) {
      const { pause, envelope: { runId }, version } = run;
      if (pause?.state !== "paused" || pause.origin !== "shutdown" || interruptTransition(run, { kind: "resume" }).state === "refused") continue;
      if (repositories.writeIntents.listByRun(runId).some(intent => intent.status === "attempting" || intent.status === "parked")) {
        const proof = readWriteAudit(() => recordedFailure(repositories, run));
        if (proof.state === "audit-mismatch") {
          appendRecoveryNotification(repositories, "RUN_WRITE_AUDIT_MISMATCH", { runId, version, reason: proof.error.message },
            { now: systemClock.now().toISOString(), runId });
          continue;
        }
        if (proof.value === undefined) continue;
      }
      if (captureDelegationResume(repositories, runId)?.length !== 0) continue;
      requireLifecycleApplied(lifecycle.resumePaused({
        commandId: startupResumeCommandId(runId, version),
        runId, expectedVersion: version,
      }));
    }
  });
}

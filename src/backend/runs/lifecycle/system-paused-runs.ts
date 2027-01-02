import { startupResumeCommandId } from "../../../rules/commands/lifecycle-command-id.js";
import { interruptTransition } from "../../../rules/runs/run-interrupt.js";
import { RunInterruptAuditProofError } from "../../storage/sqlite/native-lifecycle-request.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { captureDelegationResume } from "../../storage/sqlite/delegation-retry-lineage.js";
import { holdsWriteAnswer, readWriteAudit, shutdownAnswer, unresolvedAttemptCounts } from "../../storage/sqlite/write-answer-authority.js";
import { requireLifecycleApplied } from "./run-lifecycle-outcome.js";
import type { RunRecordService } from "./run-record-service.js";

export function hasStartupResume(repositories: Pick<AuthorityRepositories, "lifecycleJournal">, runId: string, version: number): boolean {
  for (let audit = repositories.lifecycleJournal.findRunResume(runId, version); audit?.result.kind === "run";
    audit = repositories.lifecycleJournal.findRunResume(runId, audit.result.appliedVersion - 1)) {
    if (audit.request.commandId === startupResumeCommandId(runId, audit.result.appliedVersion - 1)) return true;
  }
  return false;
}

export function resumeSystemPausedRuns(database: Pick<AuthorityDatabase, "withAuthorityTransaction">, lifecycle: Pick<RunRecordService, "resumePaused">): void {
  database.withAuthorityTransaction(repositories => {
    let counts: ReadonlyMap<string, number> | undefined;
    for (const run of repositories.runs.listByPauseState("paused")) {
      const { pause, envelope: { runId }, version } = run;
      if (pause?.state !== "paused" || pause.origin !== "shutdown" || interruptTransition(run, { kind: "resume" }).state === "refused") continue;
      if (holdsWriteAnswer(repositories, run)) continue;
      const pendingWrite = repositories.writeIntents.listOwned(runId).some(intent => intent.status === "attempting" || intent.status === "parked");
      if (pendingWrite) {
        counts ??= unresolvedAttemptCounts(repositories.writeIntents.listForShutdown());
        const attempts = counts;
        const proof = readWriteAudit(() => shutdownAnswer(repositories, run, attempts));
        if (proof.state === "audit-mismatch" || proof.value === undefined) continue;
      }
      resumeCandidate(repositories, lifecycle, { runId, version, pendingWrite });
    }
  });
}

function resumeCandidate(repositories: AuthorityRepositories, lifecycle: Pick<RunRecordService, "resumePaused">,
  { runId, version, pendingWrite }: { runId: string; version: number; pendingWrite: boolean }) {
  try {
    if (captureDelegationResume(repositories, runId)?.length !== 0) return;
    const outcome = lifecycle.resumePaused({ commandId: startupResumeCommandId(runId, version), runId, expectedVersion: version });
    if (outcome.state === "refused" && outcome.refusal.reason === "unresolved-write") return;
    requireLifecycleApplied(outcome);
  } catch (error) {
    if (!(pendingWrite && error instanceof RunInterruptAuditProofError && error.runId === runId)) throw error;
  }
}

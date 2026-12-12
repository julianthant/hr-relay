import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import type { RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { requireLifecycleApplied } from "./run-lifecycle-outcome.js";
import type { RunRecordService } from "./run-record-service.js";
import { appendRecoveryNotification } from "./startup-crash-recovery.js";

export type SignInHoldCancellationInput = Readonly<{
  database: AuthorityDatabase;
  lifecycle: Pick<RunRecordService, "transition">;
  clock: Clock;
}>;

type SignInHold = Readonly<{ workerId: string; code: string; at: string }>;

function signInHoldSummary(code: string): string {
  return `RUN_SIGN_IN_HOLD_CANCELLED: ${ERROR_CATALOG.RUN_SIGN_IN_HOLD_CANCELLED.text} (${code})`;
}

function holdsWrite(repositories: AuthorityRepositories, run: RunRecord): boolean {
  const { runId, workflow, itemId } = run.envelope;
  return repositories.writeIntents.listByRun(runId).some(intent => intent.status === "parked")
    || repositories.writeIntents.listAttemptingByItem({ workflowId: workflow, itemId }).length > 0;
}

function cancellable(repositories: AuthorityRepositories, candidate: RunRecord, hold: SignInHold): RunRecord | undefined {
  const run = repositories.runs.get(candidate.envelope.runId);
  if (run?.version !== candidate.version || run.lifecycle.state !== "queued" || run.pause !== undefined) return undefined;
  if (Date.parse(run.envelope.enqueuedAt) > Date.parse(hold.at) || holdsWrite(repositories, run)) return undefined;
  return run;
}

export function cancelSignInHeldRuns(input: SignInHoldCancellationInput, candidates: readonly RunRecord[], hold: SignInHold): readonly string[] {
  return input.database.withAuthorityTransaction(repositories => {
    const now = input.clock.now().toISOString();
    const cancelled: string[] = [];
    for (const candidate of candidates) {
      const run = cancellable(repositories, candidate, hold);
      if (run === undefined) continue;
      const { runId } = run.envelope;
      requireLifecycleApplied(input.lifecycle.transition({
        commandId: lifecycleCommandId("worker-sign-in-hold-cancel", { runId, version: run.version, workerId: hold.workerId }),
        runId, expectedVersion: run.version,
        lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now, errorSummary: signInHoldSummary(hold.code) },
      }));
      appendRecoveryNotification(repositories, "RUN_SIGN_IN_HOLD_CANCELLED", { runId, workerId: hold.workerId, at: hold.at }, { now, runId });
      cancelled.push(runId);
    }
    return cancelled;
  });
}

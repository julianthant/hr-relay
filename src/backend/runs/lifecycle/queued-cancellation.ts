import type { RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import type { AuthorityRepositories, CanonicalRunClaimOutcome } from "../../storage/sqlite/authority-repositories.js";
import { requireLifecycleApplied } from "./run-lifecycle-outcome.js";
import type { RunRecordService } from "./run-record-service.js";

type LifecycleService = Pick<RunRecordService, "transition">;
type ClaimSelection = Readonly<{ now: string; admit: ((run: RunRecord) => void) | undefined;
  claim: (prepare: (run: RunRecord) => void, eligible: (run: RunRecord) => boolean) => CanonicalRunClaimOutcome }>;

function canClaim(repositories: AuthorityRepositories, run: RunRecord): boolean {
  const { runId, workflow, itemId } = run.envelope;
  return run.cancelRequested !== true || (!repositories.writeIntents.listByRun(runId).some(intent => intent.status === "parked")
    && repositories.writeIntents.listAttemptingByItem({ workflowId: workflow, itemId }).length === 0);
}

function settleQueuedCancellation(service: LifecycleService, run: RunRecord, now: string): void {
  const { runId } = run.envelope;
  requireLifecycleApplied(service.transition({ commandId: lifecycleCommandId("settle-queued-cancellation", [runId, run.version]),
    runId, expectedVersion: run.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now,
      ...(run.cancelSummary === undefined ? {} : { errorSummary: run.cancelSummary }) } }));
}

export function claimSettlingCancellations(service: LifecycleService, repositories: AuthorityRepositories, selection: ClaimSelection): CanonicalRunClaimOutcome {
  const pass = { settled: false };
  const prepare = (run: RunRecord): void => {
    if (run.cancelRequested !== true) { selection.admit?.(run); return; }
    settleQueuedCancellation(service, run, selection.now);
    pass.settled = true;
  };
  const outcome = selection.claim(prepare, run => canClaim(repositories, run));
  return pass.settled && outcome.state === "refused" && outcome.refusal.reason === "none-eligible"
    ? { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } } : outcome;
}

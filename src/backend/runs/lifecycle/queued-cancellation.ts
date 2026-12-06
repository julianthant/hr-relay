import type { RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import type { AuthorityRepositories, CanonicalRunClaimOutcome } from "../../storage/sqlite/authority-repositories.js";
import { refused, requireLifecycleApplied, RunLifecycleRefusedError } from "./run-lifecycle-outcome.js";
import type { RunRecordService } from "./run-record-service.js";

type LifecycleService = Pick<RunRecordService, "transition">;
type ClaimSelection = Readonly<{ claim: Readonly<{ now: string }>; admit: ((run: RunRecord) => void) | undefined; eligible: (run: RunRecord) => boolean }>;

/** Settles a ready, unclaimed cancellation before the selection's version check can grant a claim. */
function settleQueuedCancellation(service: LifecycleService, repositories: AuthorityRepositories, run: RunRecord, now: string): void {
  const { runId, workflow, itemId } = run.envelope;
  if (repositories.writeIntents.listByRun(runId).some(intent => intent.status === "parked")
    || repositories.writeIntents.listAttemptingByItem({ workflowId: workflow, itemId }).length > 0) {
    throw new RunLifecycleRefusedError(refused({ reason: "policy-refused" }));
  }
  requireLifecycleApplied(service.transition({ commandId: lifecycleCommandId("settle-queued-cancellation", [runId, run.version]),
    runId, expectedVersion: run.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now,
      ...(run.cancelSummary === undefined ? {} : { errorSummary: run.cancelSummary }) } }));
}

/** Claims the next eligible run, settling each ready cancellation selected first and selecting again after it. */
export function claimSettlingCancellations(service: LifecycleService, repositories: AuthorityRepositories, selection: ClaimSelection): CanonicalRunClaimOutcome {
  const pass = { settled: false };
  const prepare = (run: RunRecord): void => {
    if (run.cancelRequested !== true) { selection.admit?.(run); return; }
    settleQueuedCancellation(service, repositories, run, selection.claim.now);
    pass.settled = true;
  };
  let outcome = repositories.runs.claimEligible(selection.claim, prepare, selection.eligible);
  // Each pass terminalizes the cancelled row it selected, so selection ends.
  while (pass.settled && outcome.state === "refused" && outcome.refusal.reason === "none-eligible") {
    pass.settled = false;
    outcome = repositories.runs.claimEligible(selection.claim, prepare, selection.eligible);
  }
  return outcome;
}

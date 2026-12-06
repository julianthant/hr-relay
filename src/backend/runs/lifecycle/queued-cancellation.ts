import type { RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { refused, requireLifecycleApplied, RunLifecycleRefusedError } from "./run-lifecycle-outcome.js";
import type { RunRecordService } from "./run-record-service.js";

/** Settles a ready, unclaimed cancellation before the selection's version check can grant a claim. */
export function settleQueuedCancellation(service: Pick<RunRecordService, "transition">, repositories: AuthorityRepositories, run: RunRecord, now: string): void {
  const { runId, workflow, itemId } = run.envelope;
  if (repositories.writeIntents.listByRun(runId).some(intent => intent.status === "parked")
    || repositories.writeIntents.listAttemptingByItem({ workflowId: workflow, itemId }).length > 0) {
    throw new RunLifecycleRefusedError(refused({ reason: "policy-refused" }));
  }
  requireLifecycleApplied(service.transition({ commandId: lifecycleCommandId("settle-queued-cancellation", [runId, run.version]),
    runId, expectedVersion: run.version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now,
      ...(run.cancelSummary === undefined ? {} : { errorSummary: run.cancelSummary }) } }));
}

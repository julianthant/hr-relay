import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import type { RunRecord } from "../../../models/run/record.js";
import { FailureRecordSchema } from "../../../models/trust/failure.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { deriveFailureFingerprint } from "../../../rules/runs/failure-fingerprint.js";
import type { AuthorityRepositories, CanonicalRunClaimOutcome } from "../../storage/sqlite/authority-repositories.js";
import { recordedFailure } from "../../storage/sqlite/write-answer-authority.js";
import { buildTerminalAuthorization } from "./terminal-authorization.js";
import { requireLifecycleApplied } from "./run-lifecycle-outcome.js";
import type { RunRecordService } from "./run-record-service.js";

type LifecycleService = Pick<RunRecordService, "transition" | "terminalize">;
type ClaimSelection = Readonly<{ now: string; admit: ((run: RunRecord) => void) | undefined;
  journalClaim: (run: RunRecord, commandId: string) => void;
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

type RecordedFailure = NonNullable<ReturnType<typeof recordedFailure>>;

function settleRecordedFailure(service: LifecycleService, run: RunRecord, { intent, commandId, reason }: RecordedFailure, now: string): void {
  const { runId, traceId, attempt, workflow } = run.envelope;
  const { nodeId } = intent.recheck, { taskId } = intent;
  const code = "RUN_READ_BACK_FAILED", summary = ERROR_CATALOG[code].text;
  const failure = FailureRecordSchema.parse({
    diagnosticSafetyVersion: 1, failureId: lifecycleCommandId("read-back-failure", commandId),
    fingerprint: deriveFailureFingerprint({ workflowId: workflow, nodeId, taskId, code }),
    runId, nodeId, taskId, traceId, attempt, workflowId: workflow, code, summary, transient: false, writeState: "unknown", action: { operation: "commit" },
    causeChain: [{ code, summary, role: "primary", transient: false }], remediation: [{ kind: "operator-action", message: summary }],
    writeAuthorityReason: reason, occurredAt: now,
  });
  requireLifecycleApplied(service.terminalize({ kind: "failure", commandId: lifecycleCommandId("failure", { runId, failureId: failure.failureId }),
    terminal: { failure, authorization: buildTerminalAuthorization({ run, authorizedAt: now, consequence: { kind: "failed", failure } }) } }, undefined));
}

export function claimSettlingEndings(service: LifecycleService, repositories: AuthorityRepositories, selection: ClaimSelection): CanonicalRunClaimOutcome {
  const pass = { settled: false };
  const prepare = (run: RunRecord): void => {
    if (run.cancelRequested === true) {
      settleQueuedCancellation(service, run, selection.now);
      pass.settled = true;
    } else if (recordedFailure(repositories, run) === undefined) selection.admit?.(run);
  };
  const outcome = selection.claim(prepare, run => canClaim(repositories, run));
  const recorded = outcome.state === "claimed" ? recordedFailure(repositories, outcome.run) : undefined;
  if (outcome.state === "claimed" && recorded !== undefined) {
    selection.journalClaim(outcome.run, lifecycleCommandId("claim-recorded-failure", recorded.commandId));
    settleRecordedFailure(service, outcome.run, recorded, selection.now);
    return { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } };
  }
  return pass.settled && outcome.state === "refused" && outcome.refusal.reason === "none-eligible"
    ? { state: "refused", refusal: { reason: "none-eligible", cancellationSettled: true } } : outcome;
}

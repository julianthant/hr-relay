import { flushSettlementDiagnostics } from "./settlement-diagnostics.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { SAVED_BUILD_CHANGED_MESSAGE } from "../../../rules/write-safety/parked-resolution.js";
import { deriveWriteAuthorityReason } from "../../../rules/write-safety/write-authority-reason.js";
import { notSavedHoldMessage, otherTransactionHoldMessage } from "../../runs/decisions/decision-catalog.js";
import { requireLifecycleApplied } from "../../runs/lifecycle/run-record-service.js";
import type { ExecutionBase } from "./run-claim-control.js";
import type { RunExecutionContext } from "./run-execution-contract.js";
import { RunExecutionOutcomeSchema } from "./run-execution-outcome.js";
import { requestedParkedWriteRecheck } from "./run-execution-write.js";

type Failure = Parameters<RunExecutionContext["terminalizeAsFailure"]>[0];
type Request = NonNullable<ReturnType<typeof requestedParkedWriteRecheck>>;

function unprovedPart({ initial }: ExecutionBase, failure: Failure | undefined) {
  if (failure?.code === "WRITE_NOT_STARTED") return "new-save";
  if (failure?.code === "EARLIER_SAVE_UNRESOLVED") return "earlier-save";
  return failure?.taskId !== undefined && failure.nodeId !== initial.envelope.startAt && failure.code !== "RESUME_VALIDATION_FAILED"
    ? "earlier-read" : "earlier-results";
}

function holdMessage(base: ExecutionBase, { intent, command }: Request, failure: Failure | undefined, cancelled: boolean) {
  const notSaved = command.type === "resolve-write-absent";
  if (cancelled) return `The run stopped ${notSaved ? "before saving again" : "before checking the save"}. Answer again to check it.`;
  if (failure?.code === "TRANSACTION_NOT_REVIEWED") return otherTransactionHoldMessage(intent.taskId);
  if (notSaved) return notSavedHoldMessage(intent.taskId, unprovedPart(base, failure));
  return command.type === "recheck-write" && command.payload.operatorConfirmedSaved === true && failure?.code === "WRITE_BUILD_CHANGED"
    ? SAVED_BUILD_CHANGED_MESSAGE : "The original evidence could not be verified. Check it before requesting another receipt lookup.";
}

export function prerequisiteHold(base: ExecutionBase) {
  const { deps, runId, initial, nodes, envelope, getRun, requireOriginalClaim, checkCancellation, workerTransition, instant, finishTaskStep } = base;
  const node = nodes.find(candidate => candidate.id === envelope.startAt);
  if (node?.kind !== "transaction") return;
  const request = deps.authority.withAuthorityTransaction?.(repositories => requestedParkedWriteRecheck(repositories, initial, node));
  if (request === undefined) return;
  const { intent, command } = request;
  return (failure?: Failure, cancelled = false) => {
    const outcome = deps.authority.withAuthorityTransaction?.(repositories => {
      const run = getRun();
      requireOriginalClaim(run);
      if (!cancelled) checkCancellation(run);
      const stored = repositories.writeIntents.get(intent.writeIntentId);
      if (stored?.status === "committed" || stored?.status === "retryable") return;
      if (command.type === "resolve-write-absent" && stored?.generation !== intent.generation) return;
      const current = requestedParkedWriteRecheck(repositories, run, node);
      if (current === undefined || canonicalJsonStringify(current) !== canonicalJsonStringify(request)) throw new Error("recheck-hold-owner-changed");
      const now = instant();
      const message = holdMessage(base, request, failure, cancelled);
      const { writeIntentId, generation } = intent;
      finishTaskStep(cancelled ? "cancelled" : "failed");
      repositories.writeIntents.parkRecheck({ writeIntentId, generation, expectedVersion: intent.version, commandId: request.command.commandId,
        code: "unknown", message, now, authorityReason: deriveWriteAuthorityReason("recovery-probe-unknown", "authority-row", "recheck-prerequisite-unproved") });
      requireLifecycleApplied(workerTransition(run, { state: "parked-write", writeIntentId, intentGeneration: generation,
        parkedAt: now, code: "unknown", message }));
      return RunExecutionOutcomeSchema.parse({ state: "parked-write", runId, writeIntentId, intentGeneration: generation, code: "unknown" });
    });
    if (outcome !== undefined) return flushSettlementDiagnostics(deps.flushDiagnostics, deps.log).then(() => outcome);
  };
}

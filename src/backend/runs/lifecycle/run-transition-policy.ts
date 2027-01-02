import { canCancelWaitingSave } from "../../storage/sqlite/write-answer-authority.js";
import type { z } from "zod";
import { runTransitionViolation, type RunRecord } from "../../../models/run/record.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { authenticateParkedWriteRecheck, authenticateParkedWriteResolution } from "../../../rules/write-safety/parked-resolution.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateCancellationSource } from "../../storage/sqlite/delegation-authority.js";
import { CanonicalTransitionRequestSchema, CanonicalWriteResolutionTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { refused } from "./run-lifecycle-outcome.js";

export type Transition = z.infer<typeof CanonicalTransitionRequestSchema>;
export type StateChange = Extract<Transition, { lifecycle: unknown }>;
type Resolution = z.infer<typeof CanonicalWriteResolutionTransitionRequestSchema>;
type Settlement = Exclude<Resolution["writeResolution"], { kind: "recheck" }>;

export const TERMINAL_SELF_EDGE_REFUSAL = "terminal has no self-edge; a settled outcome is settled";

export function cancellationOrigin(repositories: AuthorityRepositories, request: Transition, run: RunRecord) {
  const cancellationSource = "cancellationSource" in request ? request.cancellationSource : undefined;
  if (cancellationSource !== undefined) {
    if (!("lifecycle" in request) || request.lifecycle.state !== "terminal" || request.lifecycle.outcome !== "cancelled"
      || request.commandId !== lifecycleCommandId("operator-cancel", { commandId: cancellationSource.commandId, runId: request.runId })) throw new Error("delegation-cancellation-request-mismatch");
    const source = authenticateCancellationSource(repositories, run, cancellationSource);
    if (source.family === "run" && run.envelope.runId === cancellationSource.rootRunId && source.target.expectedVersion !== request.expectedVersion) throw new Error("delegation-cancellation-version-mismatch");
  }
  return cancellationSource;
}

export function cascadeMembers(repositories: AuthorityRepositories, root: RunRecord) {
  const members: RunRecord[] = [];
  const collect = (runId: string): void => {
    for (const child of repositories.runs.listChildren(runId)) {
      const edge = repositories.dependencies.lifecycleEdgeForChild(runId, child.envelope.runId);
      if (edge?.policy.cascadeCancel === "independent") continue;
      collect(child.envelope.runId);
      members.push(child);
    }
  };
  collect(root.envelope.runId);
  return members;
}

function blocksCancellation(repositories: AuthorityRepositories, request: StateChange, run: RunRecord) {
  return request.lifecycle.state === "terminal" && request.lifecycle.outcome === "cancelled"
    && !("cancellationSource" in request && request.cancellationSource?.rootRunId === request.runId && canCancelWaitingSave(repositories, run))
    && repositories.writeIntents.listByRun(request.runId).some(intent => intent.status === "parked" || intent.status === "attempting");
}

export function transitionRefusal(repositories: AuthorityRepositories, request: StateChange, run: RunRecord) {
  const isWriteResolution = "writeResolution" in request;
  if (request.lifecycle.state === "terminal" && request.lifecycle.launchFailure !== undefined) return refused({ reason: "policy-refused" });
  if (blocksCancellation(repositories, request, run)) return refused({ reason: "policy-refused" });
  if (!isWriteResolution && run.lifecycle.state === "parked-write"
    && request.lifecycle.state === "queued") {
    return refused({ reason: "illegal-transition", from: run.lifecycle.state,
      to: request.lifecycle.state, message: "write resolution requires its continuation node" });
  }
  if (!isWriteResolution && run.lifecycle.state === "parked-gate"
    && request.lifecycle.state === "queued"
    && (request.lifecycle.requeuedFrom !== undefined || request.lifecycle.notBefore !== undefined)) {
    return refused({ reason: "illegal-transition", from: run.lifecycle.state,
      to: request.lifecycle.state, message: "gate resolution cannot add queued metadata" });
  }
  return workerDoorRefusal(request, run);
}

function workerDoorRefusal(request: StateChange, run: RunRecord) {
  const violation = run.lifecycle.state === "terminal"
    && canonicalJsonStringify(run.lifecycle) === canonicalJsonStringify(request.lifecycle)
    ? TERMINAL_SELF_EDGE_REFUSAL
    : runTransitionViolation(run.lifecycle, request.lifecycle);
  if (violation !== undefined || request.lifecycle.state === "claimed" || (run.lifecycle.state === "queued" && request.lifecycle.state === "parked-write")
    || (request.lifecycle.state === "terminal" && (request.lifecycle.outcome === "done" || request.lifecycle.outcome === "failed"))) {
    return refused({ reason: "illegal-transition", from: run.lifecycle.state,
      to: request.lifecycle.state, message: violation === undefined ? "transition requires the worker door" : violation });
  }
}

function resolutionEvidence(repositories: AuthorityRepositories, request: Resolution,
  lifecycle: Extract<RunRecord["lifecycle"], { state: "parked-write" }>) {
  const resolution = request.writeResolution;
  const identity = resolution.kind === "operator" ? resolution.binding : resolution;
  const intent = repositories.writeIntents.get(identity.writeIntentId);
  const attempt = repositories.writeAttempts.get(identity.writeAttemptId);
  if (intent === undefined || attempt === undefined || intent.status === "observed-present"
    || intent.runId !== request.runId || intent.generation !== identity.generation || intent.currentAttemptId !== identity.writeAttemptId
    || intent.bindingProofDigest !== identity.bindingProofDigest || lifecycle.writeIntentId !== intent.writeIntentId
    || lifecycle.intentGeneration !== intent.generation) throw new Error("write-resolution-continuation-settlement-mismatch");
  return { intent, attempt };
}

export function verifyResolution(repositories: AuthorityRepositories, request: Resolution,
  lifecycle: Extract<RunRecord["lifecycle"], { state: "parked-write" }>, readAudit: (id: string) => unknown): string | undefined {
  const { intent, attempt } = resolutionEvidence(repositories, request, lifecycle);
  const resolution = request.writeResolution;
  const auditId = resolution.kind === "operator" ? resolution.binding.auditId
    : resolution.kind === "recheck" && intent.status === "parked" ? intent.recheck?.auditId : undefined;
  const audit = auditId === undefined ? undefined : readAudit(auditId);
  if (resolution.kind === "recheck") {
    if (intent.status !== "parked" || intent.recheck?.commandId !== resolution.commandId
      || intent.recheck.nodeId !== request.startAt || intent.recheck.expectedRunVersion !== request.expectedVersion
      || request.commandId !== lifecycleCommandId("write-recheck", resolution.commandId)) throw new Error("write-recheck-continuation-binding-mismatch");
    authenticateParkedWriteRecheck(intent, attempt, repositories.commands.get(resolution.commandId),
      audit);
    return intent.recheck.requestedAt;
  }
  verifySettlement(repositories, { request, resolution }, { intent, attempt }, audit);
}

function verifySettlement(repositories: AuthorityRepositories, { request, resolution }: { request: Resolution; resolution: Settlement },
  { intent, attempt }: ReturnType<typeof resolutionEvidence>, audit: unknown) {
  if (intent.status !== "committed" && intent.status !== "retryable") throw new Error("write-resolution-continuation-settlement-mismatch");
  const decision = resolution.kind === "operator" ? resolution.binding.decision : resolution.decision;
  if (decision === "present" ? intent.status !== "committed" : intent.status !== "retryable") throw new Error("write-resolution-continuation-settlement-mismatch");
  if (resolution.kind === "operator") {
    authenticateParkedWriteResolution(intent, attempt, repositories.commands.get(resolution.binding.commandId),
      audit);
    if (resolution.binding.expectedRunVersion !== request.expectedVersion || resolution.binding.runId !== request.runId
      || canonicalJsonStringify(intent.resolution) !== canonicalJsonStringify(resolution.binding)) throw new Error("write-resolution-continuation-binding-mismatch");
  } else if (intent.resolution !== undefined || (intent.status === "committed" ? attempt.outcome.state !== "committed"
    : attempt.outcome.state !== "safe-to-retry" || intent.settlement.state === "operator-confirmed-absent")) throw new Error("write-resolution-continuation-recovery-proof-mismatch");
}

import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { OcrApprovedSnapshotSchema, ocrSnapshotDigest, type OcrReviewRevision } from "../../../models/ocr/review.js";
import { findGateDecision } from "../../../models/trust/gate-decisions.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { deriveGateResultCheckpointFingerprint as deriveGateFingerprint } from "../../../models/workflow/gates.js";
import { evaluateNodeCondition } from "../../../models/workflow/node-condition.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import { checkGatePark, settleGate } from "../../../rules/runs/gate-settlement.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { type AnyWorkflowDescriptor, descriptorRuntimeNodes } from "../../../workflow-kit/workflow.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { assertOcrReviewChildrenCurrent, assertOcrSelectionCurrent, readOcrReviewAuthority } from "../lifecycle/ocr-review-authority.js";
import { signerEvidenceMatchesCurrentDescriptor } from "../lifecycle/ocr-review-checkpoints.js";
import { runTarget, type TargetReference } from "../lifecycle/run-fan-out.js";
import { applied, type CommandApplication } from "./command-application.js";
import type { CommandKernelDependencies } from "./command-kernel.js";
import { conflict, reject } from "./command-refusal.js";
import { lifecycleRun, requireDescriptorMatchesEnvelope, requireOcrReviewDescriptor, requireRun, resolveDescriptorOrReject } from "./run-command-context.js";
import { gateEvidenceScope, verifyGateEvidenceCurrent } from "./gate-evidence.js";

type GateRequest = Extract<CommandRequest, { family: "gate" }>;
type GateSource = "operator" | "workbook-reference";

export function deriveGateResultCheckpointFingerprint(result: unknown): string {
  return deriveGateFingerprint(result);
}

function requirePark(repositories: AuthorityRepositories, request: GateRequest) {
  const current = requireRun(repositories, request, request.target.runId);
  const park = checkGatePark(current, request.target);
  if (park.state === "stale-version") {
    conflict(
      request,
      park.currentVersion,
      `run ${request.target.runId} is at version ${String(park.currentVersion)}, not `
      + `${String(request.target.expectedVersion)}; refresh before resolving the gate`,
    );
  }
  if (park.state === "not-parked") {
    reject(
      request,
      "invalid-state",
      `run ${request.target.runId} is ${park.lifecycleState}; only a parked-gate run has a gate to resolve`,
    );
  }
  if (park.state === "wrong-gate") {
    reject(
      request,
      "invalid-state",
      `run ${request.target.runId} is parked on gate ${park.gateId}, not ${request.target.gateId}`,
    );
  }
  return { current, park };
}

function gateResult(request: GateRequest, descriptor: AnyWorkflowDescriptor, source: GateSource) {
  const node = descriptorRuntimeNodes(descriptor)
    .find((candidate) => candidate.kind === "gate" && String(candidate.id) === String(request.target.gateId));
  if (node === undefined || node.kind !== "gate") {
    throw new Error(
      `run ${request.target.runId} is parked on gate ${request.target.gateId}, which ${descriptor.id} does not declare; `
      + "the stored park is inconsistent with the descriptor",
    );
  }
  const declaration = findGateDecision(descriptor.id, request.target.gateId);
  if ((declaration !== undefined && declaration.resolution.source !== source)
    || (declaration === undefined && source !== "operator")) {
    reject(request, "policy-refused", "This gate must be resolved through its declared evidence source.");
  }
  if (node.resolvedBy !== "operator") {
    reject(
      request,
      "invalid-state",
      `gate ${request.target.gateId} is resolved by ${node.resolvedBy}; only its registered source may settle it`,
    );
  }
  const expectedSchemaHash = deriveSchemaHash(node.result, "output");
  if (request.payload.result.schemaHash !== expectedSchemaHash) {
    reject(
      request,
      "schema-mismatch",
      `gate ${request.target.gateId} result is bound to schema ${request.payload.result.schemaHash.slice(0, 12)}…, `
      + `but the descriptor's exact gate schema is ${expectedSchemaHash.slice(0, 12)}…`,
    );
  }
  const parsedValue = node.result.safeParse(request.payload.result.value);
  if (!parsedValue.success) {
    reject(
      request,
      "schema-mismatch",
      `gate ${request.target.gateId} result does not parse through the descriptor's exact gate schema: `
      + `${parsedValue.error.issues.map((issue) => issue.message).join("; ")}`,
    );
  }
  return { node, expectedSchemaHash, parsedValue };
}

function requireCurrentReviewChildren(repositories: AuthorityRepositories, runId: string,
  { descriptor, seed, resolver }: { descriptor: AnyWorkflowDescriptor; seed: OcrReviewRevision["seed"]; resolver: CommandKernelDependencies["descriptors"] }): void {
  const lookupNodes = (["lookup-identities", "lookup-signers"] as const).filter(nodeId =>
    descriptorRuntimeNodes(descriptor).some(node => node.kind === "child-run" && node.id === nodeId));
  const signerEvidence = assertOcrReviewChildrenCurrent(repositories, runId, seed, lookupNodes);
  if (signerEvidence !== undefined && !signerEvidenceMatchesCurrentDescriptor(signerEvidence, id => resolver.resolve(id))) {
    throw new OcrReviewRefusedError();
  }
}

function approveReview(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: GateRequest,
  { descriptor, now, parsedValue }: { descriptor: AnyWorkflowDescriptor; now: string; parsedValue: { data: unknown } }) {
  const approval = request.payload.ocrApproval;
  if (approval === undefined || request.requestedBy !== "local-operator" || request.source !== "dashboard") reject(request, "policy-refused", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
  const review = readOcrReviewAuthority(repositories, dependencies.lifecycle, request.target.runId);
  if (review === undefined || review.revision.revision !== approval.expectedRevision || review.digest !== approval.reviewDigest) reject(request, "invalid-state", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
  requireCurrentReviewChildren(repositories, request.target.runId, { descriptor, seed: review.revision.seed,
    resolver: dependencies.readableDescriptors ?? dependencies.descriptors });
  const parsed = OcrApprovedSnapshotSchema.safeParse({ snapshotId: request.commandId, sourceRunId: request.target.runId,
    revision: review.revision.revision, reviewDigest: review.digest, selectedRecordIds: approval.selectedRecordIds,
    records: approval.selectedRecordIds.map(id => review.revision.records.find(record => record.recordId === id)),
    approvedBy: request.requestedBy, approvedAt: now });
  if (!parsed.success) reject(request, "invalid-state", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
  const snapshot = parsed.data;
  assertOcrSelectionCurrent(review.revision.seed, snapshot.records);
  const parent = review.run.envelope.parent;
  const host = parent === undefined ? undefined : repositories.runs.get(parent.runId);
  const refusal = host === undefined ? undefined
    : resolveDescriptorOrReject(dependencies, request, host.envelope.workflow).approvedOcrRecordsRefusal?.(snapshot.records);
  if (refusal !== undefined) reject(request, "invalid-state", ERROR_CATALOG[refusal].text);
  if (canonicalJsonStringify(parsedValue.data) !== canonicalJsonStringify({ snapshotId: snapshot.snapshotId,
    sourceRunId: snapshot.sourceRunId, revision: snapshot.revision, digest: ocrSnapshotDigest(snapshot) })) reject(request, "schema-mismatch", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
  repositories.ocrReviews.approve(snapshot);
}

export function executeResolveGate(
  dependencies: CommandKernelDependencies,
  repositories: AuthorityRepositories,
  request: GateRequest,
  { now, source }: { now: string; source: GateSource },
): CommandApplication {
  const { current, park } = requirePark(repositories, request);
  const approvingOcr = current.envelope.workflow === "ocr" && String(request.target.gateId) === "approve-records";
  const descriptor = approvingOcr ? requireOcrReviewDescriptor(dependencies, repositories, request, current)
    : resolveDescriptorOrReject(dependencies, request, current.envelope.workflow);
  requireDescriptorMatchesEnvelope(request, descriptor, current);
  const { node, expectedSchemaHash, parsedValue } = gateResult(request, descriptor, source);
  const context = { repositories, request, descriptor, gate: node, run: current };
  const evidenceScope = gateEvidenceScope(context);
  if (node.when !== undefined && !evaluateNodeCondition(node.when, evidenceScope)) {
    reject(
      request,
      "invalid-state",
      `gate ${request.target.gateId} on run ${request.target.runId} is now skipped by its declared condition; `
      + "no gate result was recorded",
    );
  }
  verifyGateEvidenceCurrent(context, evidenceScope, now);
  if (approvingOcr) approveReview(dependencies, repositories, request, { descriptor, now, parsedValue });
  else if (request.payload.ocrApproval !== undefined) reject(request, "invalid-state", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
  const resumed = settleGate(park, {
    resolver: { commandId: request.commandId, resolvedBy: request.requestedBy },
    result: { schemaHash: expectedSchemaHash, value: JsonValueSchema.parse(parsedValue.data) },
    now,
    pid: process.pid,
  }, {
    gateResults: repositories.gateResults,
    timelineEvents: repositories.timelineEvents,
    resume: (transition) => lifecycleRun(request, dependencies.lifecycle.transition(transition)),
  });
  const gateReference: TargetReference = {
    family: "gate",
    runId: request.target.runId,
    gateId: request.target.gateId,
  };
  return applied(request, [gateReference, runTarget(request.target.runId)], [{
    target: gateReference,
    before: current.version,
    after: resumed.version,
  }]);
}

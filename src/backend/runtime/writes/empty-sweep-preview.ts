import type { RunRecord } from "../../../models/run/record.js";
import type { FailureRecord } from "../../../models/trust/failure.js";
import { failureCodeFromTaskCode } from "../../../models/failures/error-catalog.js";
import { ucpathPendingTransactionSetDigest } from "../../../models/systems/ucpath/delete-pending-terminations.js";
import { type UcpathPendingTransactionSet, UcpathPendingSweepSettlementProofSchema, UcpathPendingSweepTargetSchema } from "../../../models/ui/ucpath-smart-hr-termination.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";

type PriorEvidence = Readonly<{
  runs: Pick<AuthorityRepositories["runs"], "get">;
  failures: Pick<AuthorityRepositories["failures"], "get">;
}>;

function correctedEmployeeField(preview: SweepPreview, authority: PriorEvidence) {
  const { descriptor, binding: { source } } = preview;
  const policy = descriptor.emptySweepCorrection;
  const correction = source.failureCorrection;
  if (policy === undefined || preview.nodeId !== policy.sweepNode || correction === undefined || source.gateCorrection !== undefined) return;
  const declared = descriptor.failureCorrections?.some(entry => entry.nodeId === policy.lookupNode
    && entry.inputField === correction.inputField && failureCodeFromTaskCode(entry.code) === "EMPLOYEE_NOT_FOUND");
  if (!declared) return;
  const prior = failedDryRun(preview, authority, correction.failureId);
  if (prior !== undefined && matchesJobFailure(prior, policy.lookupNode, correction.failureId, authority.failures.get(correction.failureId))) {
    return correction.inputField;
  }
}

function failedDryRun({ descriptor, binding: { source } }: SweepPreview, authority: PriorEvidence, failureId: string) {
  const prior = authority.runs.get(source.runId);
  if (prior === undefined || prior.version !== source.expectedVersion || prior.envelope.runId !== source.runId
    || prior.envelope.workflow !== descriptor.id || !prior.envelope.dryRun || prior.lifecycle.state !== "terminal"
    || prior.lifecycle.outcome !== "failed" || prior.lifecycle.failureId !== failureId) return;
  return prior;
}

function matchesJobFailure(prior: RunRecord, lookupNode: string, failureId: string, failure: FailureRecord | undefined) {
  return failure?.failureId === failureId && failure.runId === prior.envelope.runId
    && failure.traceId === prior.envelope.traceId && failure.attempt === prior.envelope.attempt
    && failure.workflowId === prior.envelope.workflow && failure.nodeId === lookupNode
    && failure.taskId === "ucpath/read-job-summary" && failure.code === "EMPLOYEE_NOT_FOUND" && failure.writeState === "not-attempted";
}

type SweepPreview = Readonly<{
  descriptor: AnyWorkflowDescriptor;
  workflow: string;
  nodeId: string;
  taskId: string;
  binding: NonNullable<RunRecord["envelope"]["sourceBound"]>;
  hasDurable: boolean;
  input: JsonValue;
  commitInput: unknown;
  proof: unknown;
}>;

export function emptySweepAfterCorrection(preview: SweepPreview, authority: PriorEvidence) {
  const { binding, input } = preview;
  if (preview.workflow !== preview.descriptor.id || preview.taskId !== "ucpath/delete-pending-terminations"
    || binding.warnings.length !== 0 || preview.hasDurable) return false;
  const field = correctedEmployeeField(preview, authority);
  if (field === undefined) return false;
  const { emplId, observedSet } = UcpathPendingSweepTargetSchema.parse(preview.commitInput);
  return typeof input === "object" && input !== null && Object.hasOwn(input, field)
    && Reflect.get(input, field) === emplId && matchesEmptySet(observedSet, preview.proof);
}

function matchesEmptySet(observedSet: UcpathPendingTransactionSet, raw: unknown) {
  const proof = UcpathPendingSweepSettlementProofSchema.parse(raw);
  return observedSet.eligible.length === 0 && observedSet.protected.length === 0 && proof.emplId === observedSet.emplId
    && proof.scannedRowCount === 0 && proof.selectedTransactionIds === "none" && proof.protectedTransactionIds === "none"
    && proof.setDigest === ucpathPendingTransactionSetDigest(observedSet);
}

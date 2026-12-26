import type { RunRecord } from "../../../models/run/record.js";
import type { FailureRecord } from "../../../models/trust/failure.js";
import type { RerunSource } from "../../../models/run/rerun.js";
import { ucpathPendingTransactionSetDigest } from "../../../models/systems/ucpath/delete-pending-terminations.js";
import { type UcpathPendingTransactionSet, UcpathPendingSweepSettlementProofSchema, UcpathPendingSweepTargetSchema } from "../../../models/ui/ucpath-smart-hr-termination.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";

type PriorEvidence = Readonly<{
  runs: Pick<AuthorityRepositories["runs"], "get">;
  failures: Pick<AuthorityRepositories["failures"], "get">;
}>;

function correctedJobLookup(source: RerunSource, authority: PriorEvidence) {
  const correction = source.failureCorrection;
  if (correction?.inputField !== "operatorEmployeeId" || source.gateCorrection !== undefined) return false;
  const prior = authority.runs.get(source.runId);
  if (prior === undefined || prior.version !== source.expectedVersion || prior.envelope.runId !== source.runId
    || prior.envelope.workflow !== "separations" || !prior.envelope.dryRun || prior.lifecycle.state !== "terminal"
    || prior.lifecycle.outcome !== "failed" || prior.lifecycle.failureId !== correction.failureId) return false;
  return matchesJobFailure(prior, correction.failureId, authority.failures.get(correction.failureId));
}

function matchesJobFailure(prior: RunRecord, failureId: string, failure: FailureRecord | undefined) {
  return failure?.failureId === failureId && failure.runId === prior.envelope.runId
    && failure.traceId === prior.envelope.traceId && failure.attempt === prior.envelope.attempt
    && failure.workflowId === prior.envelope.workflow && failure.nodeId === "job-summary"
    && failure.taskId === "ucpath/read-job-summary" && failure.code === "EMPLOYEE_NOT_FOUND" && failure.writeState === "not-attempted";
}

type SweepPreview = Readonly<{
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
  if (preview.workflow !== "separations" || preview.nodeId !== "clear-pending" || preview.taskId !== "ucpath/delete-pending-terminations"
    || binding.warnings.length !== 0 || preview.hasDurable || !correctedJobLookup(binding.source, authority)) return false;
  const { emplId, observedSet } = UcpathPendingSweepTargetSchema.parse(preview.commitInput);
  if (typeof input !== "object" || input === null || !("operatorEmployeeId" in input) || input.operatorEmployeeId !== emplId) return false;
  return matchesEmptySet(observedSet, preview.proof);
}

function matchesEmptySet(observedSet: UcpathPendingTransactionSet, raw: unknown) {
  const proof = UcpathPendingSweepSettlementProofSchema.parse(raw);
  return observedSet.eligible.length === 0 && observedSet.protected.length === 0 && proof.emplId === observedSet.emplId
    && proof.scannedRowCount === 0 && proof.selectedTransactionIds === "none" && proof.protectedTransactionIds === "none"
    && proof.setDigest === ucpathPendingTransactionSetDigest(observedSet);
}

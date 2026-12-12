import { continuationEvidenceDigest } from "../../storage/sqlite/run-continuation.js";
import { OcrApprovedSnapshotSchema, ocrSnapshotDigest } from "../../../models/ocr/review.js";
import { RunRecordSchema, type RunRecord } from "../../../models/run/record.js";
import { DelegationTerminalEvidenceSchema, RunResultRecordSchema, deriveTerminalFailureDigest, terminalEvidenceResult, type RunResultRecord } from "../../../models/run/result.js";
import { deriveEvidenceEntryId, deriveEvidenceReceiptId } from "../../../models/trust/evidence-identity.js";
import { RunEvidenceReceiptSchema, type RunEvidenceReceipt } from "../../../models/trust/evidence.js";
import { FailureRecordSchema, type FailureRecord } from "../../../models/trust/failure.js";
import { findGateDecision, findSnapshotApprovalDecision } from "../../../models/trust/gate-decisions.js";
import { deriveSchemaHash, schemaBoundValueSchema } from "../../../models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../../models/workflow/checkpoint.js";
import { GateResultRecordSchema, type GateResultRecord } from "../../../models/workflow/gates.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import type { EvidenceEntryId } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { WriteAttemptRecordSchema, WriteIntentRecordSchema } from "../../../rules/write-safety/write-safety.js";
import { descriptorRuntimeNodes } from "../../../workflow-kit/workflow.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import { createCanaryEvidenceRedactor } from "../start/protected-input.js";
import { evaluateReceiptDerivationBinding } from "../../runtime/writes/receipt-derivation-binding.js";
import type { ReceiptBuildInput, ReceiptComposition } from "./receipt-persistence.js";

function terminalRun(input: ReceiptBuildInput) {
  const { descriptor } = input;
  const run = RunRecordSchema.parse(input.run);
  const { envelope, lifecycle } = run;
  const protect = createCanaryEvidenceRedactor(run.input);
  if (lifecycle.state !== "terminal") {
    throw new Error(
      `run ${envelope.runId} is ${lifecycle.state}; a receipt states a settled verdict and a `
      + "non-terminal run has none",
    );
  }
  if (lifecycle.outcome === "interrupted") {
    throw new Error(
      `run ${envelope.runId} ended interrupted; ref write-safety recovery will requeue or settle it, and a `
      + "receipt may not name a verdict recovery has not reached",
    );
  }
  const result: RunResultRecord | undefined = input.result === undefined
    ? undefined
    : RunResultRecordSchema.parse(input.result);
  const failure: FailureRecord | undefined = input.failure === undefined
    ? undefined
    : FailureRecordSchema.parse(input.failure);
  if (lifecycle.outcome === "done" && result === undefined) {
    throw new Error(`run ${envelope.runId} is terminal done but no run result was supplied`);
  }
  if (lifecycle.outcome === "failed" && failure === undefined) {
    throw new Error(`run ${envelope.runId} is terminal failed but no failure record was supplied`);
  }
  if (failure !== undefined && failure.failureId !== lifecycle.failureId) {
    throw new Error(
      `failure ${failure.failureId} is not run ${envelope.runId}'s terminal failure `
      + `(${String(lifecycle.failureId)})`,
    );
  }
  if (result === undefined) throw new Error("terminal-evidence-result-missing");
  return { descriptor, run, envelope, lifecycle, protect, result, failure };
}

type Settlement = ReturnType<typeof terminalRun>;

function validateTerminal(context: Settlement) {
  const { result, envelope, lifecycle } = context;
  const terminalEvidence = terminalEvidenceResult(result);
  if (terminalEvidence !== undefined) {
    verifyResultIdentity(context);
    if (terminalEvidence.kind === "failed-evidence") validateFailure(context, terminalEvidence);
    else if (lifecycle.outcome !== terminalEvidence.outcome || context.run.version < terminalEvidence.appliedVersion) throw new Error("terminal-evidence-outcome-mismatch");
  } else if (lifecycle.outcome !== "done") throw new Error("terminal-evidence-payload-required");
  return terminalEvidence;
}

function validateFailure({ lifecycle, failure, run }: Settlement, terminalEvidence: Extract<ReturnType<typeof terminalEvidenceResult>, { kind: "failed-evidence" }>) {
  if (lifecycle.outcome !== "failed" || failure === undefined
    || deriveTerminalFailureDigest(failure) !== terminalEvidence.failureDigest
    || failure.failureId !== terminalEvidence.authorization.failureId
    || run.completion === undefined || run.completion.kind !== "failed"
    || run.completion.expectedVersion !== terminalEvidence.authorization.expectedVersion
    || canonicalJsonStringify(run.completion.claim) !== canonicalJsonStringify(terminalEvidence.authorization.claim)
    || run.completion.authorizedAt !== terminalEvidence.authorization.authorizedAt) throw new Error("terminal-failure-result-mismatch");
}

function continuedGates(input: ReceiptBuildInput, envelope: RunRecord["envelope"], nodes: readonly RuntimeFlowNode[]) {
  const continuedGateResults = (input.continuedGateResults ?? []).map(row => GateResultRecordSchema.parse(row));
  for (const row of continuedGateResults) {
    const reference = envelope.continuation?.gates.find(reference => reference.nodeId === row.nodeId);
    const node = nodes.find(node => node.kind === "gate" && node.id === row.nodeId);
    if (findGateDecision(envelope.workflow, row.gateId)?.resolution.source !== "workbook-reference"
      || node?.kind !== "gate" || String(row.nodeId) !== String(row.gateId)
      || row.runId === envelope.runId || "source" in row || reference === undefined || reference.runId !== row.runId
      || reference.gateId !== row.gateId || reference.digest !== continuationEvidenceDigest(row)) {
      throw new Error("receipt-continued-gate-membership-invalid");
    }
    schemaBoundValueSchema(node.result, deriveSchemaHash(node.result, "output")).parse(row.result);
  }
  return continuedGateResults;
}

function verifyApproval(input: ReceiptBuildInput, row: GateResultRecord, workflow: RunRecord["envelope"]["workflow"]) {
  const approval = findSnapshotApprovalDecision(workflow, row.gateId);
  if (approval === undefined) return;
  if ("source" in row || input.authenticateSnapshotApproval === undefined) throw new OcrReviewRefusedError();
  const reference = approval.result.safeParse(row.result.value);
  if (!reference.success || String(row.nodeId) !== String(row.gateId)
    || row.result.schemaHash !== deriveSchemaHash(approval.result, "output")
    || row.runId !== reference.data.sourceRunId || row.commandId !== reference.data.snapshotId
    || row.resolvedBy !== "local-operator") throw new OcrReviewRefusedError();
  const snapshot = OcrApprovedSnapshotSchema.parse(input.authenticateSnapshotApproval(row));
  verifySnapshot(row, reference.data, snapshot);
}

function verifySnapshot(row: Exclude<GateResultRecord, { source: unknown }>,
  data: { snapshotId: string; sourceRunId: string; revision: number; digest: string },
  snapshot: ReturnType<typeof OcrApprovedSnapshotSchema.parse>) {
  if (snapshot.snapshotId !== data.snapshotId || snapshot.sourceRunId !== data.sourceRunId
    || snapshot.revision !== data.revision || ocrSnapshotDigest(snapshot) !== data.digest
    || snapshot.approvedBy !== row.resolvedBy || snapshot.approvedAt !== row.resolvedAt) throw new OcrReviewRefusedError();
}

function receiptRecords(input: ReceiptBuildInput, { envelope, descriptor }: Settlement) {
  const checkpoints = input.checkpoints.map((record) => RunCheckpointRecordSchema.parse(record));
  for (const record of checkpoints) {
    if (record.workflowId !== envelope.workflow || record.itemId !== envelope.itemId) {
      throw new Error(
        `checkpoint ${record.nodeId} belongs to ${record.workflowId}/${record.itemId}, not to `
        + `run ${envelope.runId}'s logical item`,
      );
    }
  }
  const writes = (input.writes ?? []).map((entry) => Object.freeze({
    intent: WriteIntentRecordSchema.parse(entry.intent),
    attempts: entry.attempts.map((attempt) => WriteAttemptRecordSchema.parse(attempt)),
  }));
  const gateResults = (input.gateResults ?? []).map((row) => GateResultRecordSchema.parse(row));
  for (const row of gateResults) {
    if (row.runId !== envelope.runId) {
      throw new Error(
        `gate result for "${row.gateId}" belongs to run ${row.runId}, not to run ${envelope.runId}; `
        + "refusing to attribute another run's operator decision to this one",
      );
    }
  }
  const nodes = descriptorRuntimeNodes(descriptor);
  const continuedGateResults = continuedGates(input, envelope, nodes);
  const admittedGateResults = [...gateResults, ...continuedGateResults];
  const gateResultsByNode = new Map<string, GateResultRecord>();
  for (const row of admittedGateResults) {
    if (gateResultsByNode.has(String(row.gateId))) throw new Error("receipt-gate-evidence-duplicate");
    gateResultsByNode.set(String(row.gateId), row);
  }
  const delegations = (input.delegations ?? []).map(row => DelegationTerminalEvidenceSchema.parse(row));
  for (const row of gateResults) verifyApproval(input, row, envelope.workflow);
  return { checkpoints, writes, nodes, admittedGateResults, gateResultsByNode, delegations };
}

export function admitReceipt(input: ReceiptBuildInput, composition: ReceiptComposition, retained?: RunEvidenceReceipt) {
  RunEvidenceReceiptSchema.shape.composition.parse(composition);
  const settlement = terminalRun(input);
  const terminalEvidence = validateTerminal(settlement);
  const { run, descriptor, envelope, lifecycle, result } = settlement;
  const records = receiptRecords(input, settlement);
  const { checkpoints, writes, admittedGateResults, delegations } = records;
  const bindingInput = {
    ...(input.schemaReader === undefined ? {} : { schemaReader: input.schemaReader }),
    descriptor,
    run,
    result,
    checkpoints,
    writes: writes.map((entry) => entry.intent),
    gateResults: admittedGateResults,
    delegations,
  };
  const binding = evaluateReceiptDerivationBinding(bindingInput);
  if (binding.state === "incompatible" && (retained === undefined || descriptor.id !== envelope.workflow)) {
    throw new Error(binding.message);
  }

  const receiptId = deriveEvidenceReceiptId(envelope.runId, envelope.attempt, input.settlementVersion);
  const generatedAt = lifecycle.endedAt;
  const entryId = (
    kind: Parameters<typeof deriveEvidenceEntryId>[1],
    key: string,
  ): EvidenceEntryId => deriveEvidenceEntryId(receiptId, kind, key);
  const omittedSteps = [...new Set((envelope.stepOmissions ?? []).map((entry) => String(entry.step)))].sort();
  return { ...settlement, ...records, terminalEvidence, bindingInput, binding, receiptId, generatedAt, entryId, omittedSteps, input, composition, retained };
}

export type AdmittedReceipt = ReturnType<typeof admitReceipt>;

function verifyResultIdentity(context: Settlement) {
  const { result, envelope, lifecycle } = context;
  if (result.runId !== envelope.runId || result.workflowId !== envelope.workflow
    || result.attempt !== envelope.attempt || result.configFingerprint !== envelope.configFingerprint
    || result.configSnapshotId !== envelope.configSnapshotId || result.descriptorVersion !== envelope.descriptorVersion
    || result.contractFingerprint !== envelope.contractFingerprint || result.createdAt !== lifecycle.endedAt) throw new Error("terminal-evidence-receipt-identity-mismatch");
}

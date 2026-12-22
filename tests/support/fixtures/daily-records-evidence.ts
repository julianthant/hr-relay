import { WORKFLOW_RECORDS } from "../../../src/backend/app/registries/workflow-descriptors.js";
import { RunEvidenceReceiptSchema } from "../../../src/models/trust/evidence.js";
import { classifyEvidenceLeaf, evidenceLeaves, redactEvidenceLeaf } from "../../../src/models/trust/evidence-classification.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema } from "../../../src/models/workflow/checkpoint.js";
import { SeparationsVerifyIdentityApproval as approvalTask } from "../../../src/models/workflows/separations/verify-identity-approval.js";
import { ONBASE_EXAMPLE_INPUT, ONBASE_EXAMPLE_PROOF } from "../../../src/models/systems/onbase/import-document.js";
import { OnbaseCommitImport } from "../../../src/models/systems/onbase/upload-import.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { redactValue } from "../../../src/rules/redaction/redaction.js";
import { cleanReceiptOf, runRecordOf, uuidOf } from "../helpers/backend/dashboard-harness.js";

const day = "2026-08-03";
const endedAt = `${day}T16:00:00Z`;
const keyOf = () => FingerprintSchema.parse("f".repeat(64));

export function dailyRecordsEvidenceFixture(dryRun: boolean, transformed = false) {
  const seed = runRecordOf({ seed: 81, workflow: "onbase", dryRun, enqueuedAt: `${day}T15:00:00Z`,
    lifecycle: { state: "terminal", outcome: "done", endedAt } });
  const run = RunRecordSchema.parse({ ...seed, input: { ...seed.input, raw: ONBASE_EXAMPLE_INPUT,
    parsed: { ...seed.input.parsed, value: ONBASE_EXAMPLE_INPUT } } });
  const { workflow, traceId, contractFingerprint, configFingerprint } = run.envelope;
  const taskId = OnbaseCommitImport.id;
  const scope = { kind: "write-proof", taskId } as const;
  const values = evidenceLeaves(ONBASE_EXAMPLE_PROOF).map(leaf => {
    if (!transformed) return redactEvidenceLeaf(scope, leaf);
    const { classification, transform } = classifyEvidenceLeaf(scope, leaf.path);
    return { key: leaf.path, ...redactValue(classification, transform, leaf.value) };
  });
  const proved = { system: "onbase", completion: "upload-verify", recordedAt: endedAt, values };
  const receipt = RunEvidenceReceiptSchema.parse({ ...cleanReceiptOf({ seed: 81, workflow }),
    traceId, descriptorFingerprint: contractFingerprint, configFingerprint, actions: [
      { id: uuidOf(8201), taskId, kind: "commit", writeState: "verified", proofRef: uuidOf(8202),
        occurredAt: endedAt, proved: { ...proved, idempotencyKeyDigest: "b".repeat(64), proofSource: "normal-output" } },
      { id: uuidOf(8203), taskId, kind: "commit", writeState: "committed",
        occurredAt: endedAt, proved: { ...proved, idempotencyKeyDigest: "c".repeat(64), proofSource: "live-probe" } },
      { id: uuidOf(8204), taskId, kind: "commit", writeState: "unknown", occurredAt: endedAt },
      { id: uuidOf(8205), taskId, kind: "commit", writeState: "verified", proofRef: uuidOf(8206),
        occurredAt: endedAt, proved: { ...proved, idempotencyKeyDigest: "d".repeat(64), proofSource: "recovery-probe" } },
    ] });
  return { run, evidence: { records: WORKFLOW_RECORDS, workflow, day, keyOf, receipt, result: undefined, failure: undefined,
    checkpoints: { listByRunAttempt: () => [] } } };
}

export function dailyRecordsCheckpointFixture() {
  const prior = runRecordOf({ seed: 82, workflow: "separations", enqueuedAt: `${day}T15:00:00Z`,
    lifecycle: { state: "terminal", outcome: "done", endedAt } });
  const { workflow, itemId, runId, attempt, descriptorVersion, contractFingerprint } = prior.envelope;
  const checkpoint = RunCheckpointRecordSchema.parse({
    workflowId: workflow, itemId, runId, attempt, descriptorVersion, contractFingerprint, nodeId: "approval",
    implFingerprint: "c".repeat(64), claimGeneration: prior.claimGeneration, provenance: [], writtenAt: endedAt,
    output: { schemaHash: deriveSchemaHash(approvalTask.output, "output"), value: approvalTask.example },
  });
  const seed = runRecordOf({ seed: 83, workflow, attempt: 2, enqueuedAt: "2026-08-04T15:00:00Z" });
  const retry = RunRecordSchema.parse({ ...seed, envelope: { ...seed.envelope, itemId, retryOf: runId } });
  return { prior, retry, checkpoint, evidence: { records: WORKFLOW_RECORDS, workflow, day, keyOf, receipt: undefined, result: undefined, failure: undefined } };
}

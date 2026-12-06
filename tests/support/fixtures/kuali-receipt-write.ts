import { kualiFinalizationIdempotencyKey } from "../../../src/models/systems/kuali/save-separation-finalization.js";
import {
  deriveIdempotencyKeyDigest,
  deriveWriteBindingProofDigest,
  WriteAttemptRecordSchema,
  WriteIntentRecordSchema,
} from "../../../src/rules/write-safety/write-safety.js";
import type { ReceiptWriteEvidence } from "../../../src/backend/runs/provenance/evidence-receipt.js";
import { separationsKualiFinalizationDescriptor } from "../helpers/registered-workflows.js";
import { FINALIZATION_ACTION_ID, FINALIZATION_DOCUMENT, FINALIZATION_EID, FINALIZATION_FIELDS, FINALIZATION_VARIABLES } from "../helpers/kuali-finalization-fixtures.js";

export const KUALI_RUN_ID = "d1254233-dd33-4bc5-afaf-c2bf52ea693f";
export const KUALI_INTENT_ID = "9c1e4b2a-7d55-4a11-9f6e-2b8c0d3f1a77";
export const KUALI_TRACE_ID = "kt-170848-d125";
export const KUALI_ITEM_ID = "44894489-4489-4489-8489-448944894489";
const KUALI_ACTION_ID = FINALIZATION_ACTION_ID;
export const KUALI_DOCUMENT_NUMBER = FINALIZATION_DOCUMENT;
export const KUALI_EID = FINALIZATION_EID;
export const KUALI_VALUE = FINALIZATION_VARIABLES.timekeeperName;
export const KUALI_FENCED_AT = "2026-08-14T17:08:48.805Z";
export const KUALI_CONFIRMED_AT = "2026-08-14T17:08:54.867Z";
export const KUALI_IDEMPOTENCY_KEY = kualiFinalizationIdempotencyKey({
  actionId: KUALI_ACTION_ID,
  documentNumber: KUALI_DOCUMENT_NUMBER,
  emplId: KUALI_EID,
  variables: FINALIZATION_VARIABLES,
});

export const KUALI_SAVED_PROOF = Object.freeze({
  kind: "kuali-saved-finalization",
  actionId: KUALI_ACTION_ID,
  documentNumber: KUALI_DOCUMENT_NUMBER,
  observedEid: KUALI_EID,
  fields: FINALIZATION_FIELDS,
  source: "reload-read-back",
});

const KUALI_SUBJECT_EVIDENCE = Object.freeze({
  kind: "person",
  identifierKind: "eid",
  bindingDigest: "d77e42b6".padEnd(64, "0"),
  displaySuffix: String(KUALI_EID).slice(-4),
});

const KUALI_BINDING_PROOF = Object.freeze({
  kind: "subject-match",
  version: 1,
  proofId: "7f3a1c88-2e44-4b90-8a51-6d2f9c0b4e13",
  runId: KUALI_RUN_ID,
  attempt: 1,
  leaseId: "1b9d7e40-5c33-4a28-8f77-0c6e2a5b9d81",
  taskId: "kuali/save-separation-finalization",
  observationId: "kuali.rrss-document.displayed-eid",
  pageStateId: "kuali.rrss-document.finalization-staged",
  expected: KUALI_SUBJECT_EVIDENCE,
  observed: KUALI_SUBJECT_EVIDENCE,
  match: "match",
  observedAt: KUALI_FENCED_AT,
  afterPrepareSpanPath: `${KUALI_TRACE_ID}/finalize-kuali/prepare`,
});

export function kualiReceiptWrite(proofSchemaHash: string): ReceiptWriteEvidence {
  const descriptor = separationsKualiFinalizationDescriptor;
  const bindingProofDigest = deriveWriteBindingProofDigest(KUALI_BINDING_PROOF);
  const writeAttemptId = "3d5f8a12-9b04-4c6e-8a33-77e1c2b9d045";
  const intent = WriteIntentRecordSchema.parse({
    writeIntentId: KUALI_INTENT_ID,
    workflowId: descriptor.id,
    itemId: KUALI_ITEM_ID,
    taskId: "kuali/save-separation-finalization",
    system: "kuali",
    idempotencyKey: KUALI_IDEMPOTENCY_KEY,
    idempotencyKeyDigest: deriveIdempotencyKeyDigest(
      "kuali",
      KUALI_IDEMPOTENCY_KEY,
    ),
    currentAttemptId: writeAttemptId,
    generation: 1,
    runId: KUALI_RUN_ID,
    runAttempt: 1,
    bindingProof: KUALI_BINDING_PROOF,
    bindingProofDigest,
    fencedAt: KUALI_FENCED_AT,
    version: 2,
    createdAt: KUALI_FENCED_AT,
    updatedAt: KUALI_CONFIRMED_AT,
    status: "committed",
    completionProof: { schemaHash: proofSchemaHash, value: KUALI_SAVED_PROOF },
    confirmedAt: KUALI_CONFIRMED_AT,
  });
  return { intent, attempts: [committedAttempt({ writeAttemptId, bindingProofDigest, proofSchemaHash })] };
}

function committedAttempt({ writeAttemptId, bindingProofDigest, proofSchemaHash }: Readonly<{
  writeAttemptId: string;
  bindingProofDigest: string;
  proofSchemaHash: string;
}>) {
  return WriteAttemptRecordSchema.parse({
    writeAttemptId,
    writeIntentId: KUALI_INTENT_ID,
    generation: 1,
    runId: KUALI_RUN_ID,
    runAttempt: 1,
    leaseId: KUALI_BINDING_PROOF.leaseId,
    bindingProof: KUALI_BINDING_PROOF,
    bindingProofDigest,
    fencedAt: KUALI_FENCED_AT,
    outcome: {
      state: "committed",
      completionProof: {
        schemaHash: proofSchemaHash,
        value: KUALI_SAVED_PROOF,
      },
      confirmedAt: KUALI_CONFIRMED_AT,
    },
    recordedAt: KUALI_CONFIRMED_AT,
  });
}

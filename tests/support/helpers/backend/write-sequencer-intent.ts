import { UUID_5, UUID_6, UUID_7, UUID_8 } from "../../fixtures/phase1c-contract-fixtures.js";
import { deriveWriteBindingProofDigest } from "../../../../src/rules/write-safety/write-safety.js";
import {
  WRITE_FIXTURE_OBSERVATION, WRITE_FIXTURE_STAGED_STATE, WRITE_FIXTURE_NOW, WRITE_FIXTURE_WORKFLOW_ID,
  WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_ITEM_ID, WRITE_FIXTURE_KEY, WRITE_FIXTURE_KEY_DIGEST,
} from "../../fixtures/write-sequencer-contracts.js";

function foreignBindingProof(runId: string, runAttempt: number, leaseId: string) {
  return {
    kind: "subject-match",
    version: 1,
    proofId: UUID_7,
    runId,
    attempt: runAttempt,
    leaseId,
    taskId: "ucpath/submit-write-fixture",
    observationId: WRITE_FIXTURE_OBSERVATION,
    pageStateId: WRITE_FIXTURE_STAGED_STATE,
    expected: {
      kind: "person",
      identifierKind: "eid",
      bindingDigest: "a".repeat(64),
      displaySuffix: "2345",
    },
    observed: {
      kind: "person",
      identifierKind: "eid",
      bindingDigest: "a".repeat(64),
      displaySuffix: "2345",
    },
    match: "match",
    observedAt: WRITE_FIXTURE_NOW,
    afterPrepareSpanPath: "wf-090000-2222/submit-write/prepare",
  };
}


export function attemptingIntentFixture(runId: string, options: Readonly<{ intentId?: string; runAttempt?: number }> = {}) {
  const runAttempt = options.runAttempt ?? 1;
  const bindingProof = foreignBindingProof(runId, runAttempt, UUID_6);
  const bindingProofDigest = deriveWriteBindingProofDigest(bindingProof);
  const intent = {
    writeIntentId: options.intentId ?? UUID_8,
    workflowId: WRITE_FIXTURE_WORKFLOW_ID,
    itemId: runId === WRITE_FIXTURE_RUN_ID ? WRITE_FIXTURE_ITEM_ID : runId,
    taskId: "ucpath/submit-write-fixture",
    system: "ucpath",
    idempotencyKey: WRITE_FIXTURE_KEY,
    idempotencyKeyDigest: WRITE_FIXTURE_KEY_DIGEST,
    currentAttemptId: UUID_5,
    generation: 1,
    runId,
    runAttempt,
    bindingProof,
    bindingProofDigest,
    fencedAt: WRITE_FIXTURE_NOW,
    version: 1,
    createdAt: WRITE_FIXTURE_NOW,
    updatedAt: WRITE_FIXTURE_NOW,
    status: "attempting",
  };
  const attempt = {
    writeAttemptId: UUID_5,
    writeIntentId: intent.writeIntentId,
    generation: 1,
    runId,
    runAttempt,
    leaseId: UUID_6,
    bindingProof,
    bindingProofDigest,
    fencedAt: WRITE_FIXTURE_NOW,
    outcome: { state: "attempting" },
    recordedAt: WRITE_FIXTURE_NOW,
  };
  return { intent, attempt };
}

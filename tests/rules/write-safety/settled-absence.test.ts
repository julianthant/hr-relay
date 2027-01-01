import assert from "node:assert/strict";
import { it } from "vitest";
import { provesSettledAbsence } from "../../../src/rules/write-safety/settled-absence.js";
import { deriveWriteAuthorityReason } from "../../../src/rules/write-safety/write-authority-reason.js";
import { deriveWriteBindingProofDigest, WriteAttemptRecordSchema, WriteIntentRecordSchema } from "../../../src/rules/write-safety/write-safety.js";
import { ABSENCE_1, ABSENCE_2, HASH_A, LATER, LATEST, NOW, UUID_5, UUID_6, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../support/fixtures/phase1c-contract-fixtures.js";

const { writeIntentId, generation, currentAttemptId, bindingProofDigest, idempotencyKeyDigest, runId, runAttempt } = WRITE_INTENT_ATTEMPTING;
const automatic = { state: "safe-to-retry", writeIntentId, generation, decidedAt: LATEST, evidence: [ABSENCE_1, ABSENCE_2] };
const answered = { state: "operator-confirmed-absent", writeIntentId, generation, operator: "local-operator", confirmedAt: LATEST, evidence: ABSENCE_1 };
const resolution = { commandId: UUID_5, auditId: UUID_6, writeIntentId, writeAttemptId: currentAttemptId, generation, bindingProofDigest,
  idempotencyKeyDigest, runId, runAttempt, expectedRunVersion: 4, decision: "absent", resolvedAt: LATEST };
const parkedOutcome = { state: "parked", code: "unknown", message: "Synthetic lost answer",
  authorityReason: deriveWriteAuthorityReason("post-click-verifier-unknown", "probe", "Synthetic lost answer") };
const retryable = (settlement: object, fields = {}) =>
  ({ ...WRITE_INTENT_ATTEMPTING, status: "retryable", settlement, resolvedAt: LATEST, updatedAt: LATEST, version: 2, ...fields });
const settled = (outcome: object, fields = {}) => ({ ...WRITE_ATTEMPT, outcome, recordedAt: LATEST, ...fields });
const proves = (intent: object, attempt?: object) =>
  provesSettledAbsence(WriteIntentRecordSchema.parse(intent), attempt === undefined ? undefined : WriteAttemptRecordSchema.parse(attempt));

const otherProof = { ...WRITE_ATTEMPT.bindingProof, attempt: 2 };
const otherAttempts = {
  "another attempt": { writeAttemptId: UUID_5 },
  "another save": { writeIntentId: UUID_5 },
  "another generation": { generation: 2 },
  "another run": { runId: UUID_5 },
  "another run attempt": { runAttempt: 2 },
  "another binding proof": { bindingProof: otherProof, bindingProofDigest: deriveWriteBindingProofDigest(otherProof) },
  "another fence time": { fencedAt: LATER },
};

it("proves the absence an automatic check stored on both the save and its attempt", () => {
  const intent = retryable(automatic), outcome = { state: "safe-to-retry", settlement: automatic };
  assert.equal(proves(intent, settled(outcome)), true);
  assert.equal(proves(intent), false, "missing attempt");
  for (const [condition, fields] of Object.entries(otherAttempts)) assert.equal(proves(intent, settled(outcome, fields)), false, condition);
  const changed = (fields: object) => ({ ...automatic, ...fields });
  assert.equal(proves(intent, settled({ ...outcome, settlement: changed({ decidedAt: LATER }) })), false, "different stored settlement");
  assert.equal(proves(intent, settled(parkedOutcome)), false, "unsettled attempt");
  for (const [condition, settlement] of Object.entries({
    "settlement of another save": changed({ writeIntentId: UUID_5 }),
    "settlement of another generation": changed({ generation: 2 }),
    "evidence for another record": changed({ evidence: [ABSENCE_1, { ...ABSENCE_2, idempotencyKeyDigest: HASH_A }] }),
    "evidence from another query": changed({ evidence: [ABSENCE_1, { ...ABSENCE_2, queryDigest: HASH_A }] }),
    "one observation counted twice": changed({ evidence: [ABSENCE_1, ABSENCE_1] }),
    "evidence after the decision": changed({ decidedAt: LATER }),
    "evidence before the save": changed({ evidence: [{ ...ABSENCE_1, observedAt: "2026-07-31T16:59:00.000Z" }, ABSENCE_2] }),
    "answer without its command": answered,
  })) {
    assert.equal(proves(retryable(settlement), settled({ ...outcome, settlement })), false, condition);
  }
});

it("proves the absence read after Not saved only with its answer and evidence", () => {
  const intent = retryable(answered, { resolution }), attempt = settled(parkedOutcome);
  assert.equal(proves(intent, attempt), true);
  assert.equal(proves(intent), false, "missing attempt");
  for (const [condition, fields] of Object.entries(otherAttempts)) assert.equal(proves(intent, settled(parkedOutcome, fields)), false, condition);
  const { evidence: _evidence, ...unread } = answered;
  for (const [condition, changed] of Object.entries({
    "answer without a look-up": retryable(unread, { resolution }),
    "missing answer": retryable(answered),
    "evidence for another record": retryable({ ...answered, evidence: { ...ABSENCE_1, idempotencyKeyDigest: HASH_A } }, { resolution }),
    "evidence after the answer": retryable({ ...answered, confirmedAt: NOW }, { resolution }),
  })) {
    assert.equal(proves(changed, attempt), false, condition);
  }
  assert.equal(proves(intent, settled({ state: "attempting" })), false, "unsettled attempt");
  const { message, authorityReason } = parkedOutcome;
  assert.equal(proves({ ...WRITE_INTENT_ATTEMPTING, status: "parked", parkedCode: "unknown", message, authorityReason }, attempt), false, "waiting save");
});

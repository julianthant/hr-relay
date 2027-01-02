import assert from "node:assert/strict";
import { it } from "vitest";
import { assertCredentialCopyResourcesClosed, assertLogoutResourcesClosed, assertShutdownResourcesClosed } from "../../../../src/backend/storage/maintenance/profile-custody.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { ExclusiveSessionLeaseSchema } from "../../../../src/models/sessions/exclusive-session-lease.js";
import { RunIdSchema, WriteAttemptIdSchema, WriteIntentIdSchema } from "../../../../src/rules/identity/ids.js";
import { deriveWriteAuthorityReason } from "../../../../src/rules/write-safety/write-authority-reason.js";
import { WriteIntentRecordSchema } from "../../../../src/rules/write-safety/write-safety.js";
import { ABSENCE_1, ABSENCE_2, LATEST, NOW, UUID_1, UUID_6, WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";

const empty: ReturnType<AuthorityDatabase["custody"]["readProfileResourceCustody"]> = {
  authorityGeneration: 0, upgrades: [], slots: [], runs: [], writeIntents: [], duoLeases: [],
  exclusiveSessionLeases: [], pendingArtifacts: [], artifactReferences: [], configSnapshots: [],
};
const queued = RunRecordSchema.parse(QUEUED_RUN);
const paused = RunRecordSchema.parse({ ...queued, pause: {
  origin: "operator", state: "paused", commandId: UUID_1, requestedAt: NOW, pausedAt: NOW,
} });

it("requires exclusive browser identity release before shutdown can retain paused work", () => {
  const lease = ExclusiveSessionLeaseSchema.parse({ identityKey: "a".repeat(64), generation: 1,
    workerId: "onbase-worker-1", workerLeaseGeneration: 1, sessionId: UUID_6, acquiredAt: NOW, releasedAt: null });
  const facts = { ...empty, runs: [paused], exclusiveSessionLeases: [lease] };
  assert.throws(() => assertShutdownResourcesClosed(facts), /credential-maintenance-custody-unproved/u);
  assert.doesNotThrow(() => assertShutdownResourcesClosed({ ...facts,
    exclusiveSessionLeases: [ExclusiveSessionLeaseSchema.parse({ ...lease, releasedAt: NOW })] }));
});

it("retains an acknowledged pause only for shutdown, keeping credential-copy closure strict", () => {
  assert.doesNotThrow(() => assertShutdownResourcesClosed({ ...empty, runs: [paused] }));
  assert.throws(() => assertCredentialCopyResourcesClosed({ ...empty, runs: [paused] }), /credential-maintenance-custody-unproved/u);
  assert.throws(() => assertShutdownResourcesClosed({ ...empty, runs: [queued] }), /profile-shutdown-custody-unproved/u);
  const requested = RunRecordSchema.parse({ ...queued, pause: { origin: "operator", state: "requested", commandId: UUID_1, requestedAt: NOW } });
  assert.throws(() => assertShutdownResourcesClosed({ ...empty, runs: [requested] }), /profile-shutdown-custody-unproved/u);
});

it("retains UNKNOWN only under its exact parked run and generation, without permitting credential copy", () => {
  const intent = WriteIntentRecordSchema.parse(WRITE_INTENT_ATTEMPTING);
  assert.equal(intent.status, "attempting");
  if (intent.status !== "attempting") throw new Error("Synthetic submit must remain unsettled");
  const parked = RunRecordSchema.parse({ ...queued, envelope: { ...queued.envelope,
    workflow: intent.workflowId, itemId: intent.itemId, runId: intent.runId, attempt: intent.runAttempt }, lifecycle: {
    state: "parked-write", writeIntentId: intent.writeIntentId, intentGeneration: intent.generation,
    parkedAt: NOW, code: "unknown", message: "Synthetic unsettled submit",
  } });
  const facts = { ...empty, runs: [parked], writeIntents: [intent] };
  assert.doesNotThrow(() => assertShutdownResourcesClosed(facts));
  assert.throws(() => assertCredentialCopyResourcesClosed(facts), /credential-maintenance-custody-unproved/u);
  for (const lifecycle of [{ ...parked.lifecycle, writeIntentId: UUID_6 }, { ...parked.lifecycle, intentGeneration: intent.generation + 1 }]) {
    const changed = RunRecordSchema.parse({ ...parked, lifecycle });
    assert.throws(() => assertShutdownResourcesClosed({ ...facts, runs: [changed] }), /profile-shutdown-custody-unproved/u);
  }
  assert.throws(() => assertShutdownResourcesClosed({ ...facts, runs: [] }), /profile-shutdown-custody-unproved/u);
  assert.throws(() => assertShutdownResourcesClosed({ ...facts, writeIntents: [] }), /profile-shutdown-custody-unproved/u);
  assert.throws(() => assertShutdownResourcesClosed({ ...facts, runs: [paused] }), /profile-shutdown-custody-unproved/u);
  for (const envelope of [{ ...parked.envelope, workflow: "other-workflow" }, { ...parked.envelope, itemId: UUID_6 },
    { ...parked.envelope, attempt: parked.envelope.attempt + 1 }, { ...parked.envelope, runId: UUID_6 }]) {
    const changed = RunRecordSchema.parse({ ...parked, envelope });
    assert.throws(() => assertShutdownResourcesClosed({ ...facts, runs: [changed] }), /profile-shutdown-custody-unproved/u);
  }
});

it("accepts shutdown custody only for the exact authenticated terminal read-back owner", () => {
  const intent = WriteIntentRecordSchema.parse({ ...WRITE_INTENT_ATTEMPTING, status: "parked", parkedCode: "unknown",
    message: "Synthetic read-back failure",
    authorityReason: deriveWriteAuthorityReason("post-click-verifier-unknown", "probe", "Synthetic read-back failure") });
  assert.ok(intent.status === "parked");
  const run = RunRecordSchema.parse({ ...queued,
    envelope: { ...queued.envelope, workflow: intent.workflowId, itemId: intent.itemId, runId: intent.runId, attempt: intent.runAttempt },
    version: 2, claimGeneration: 1,
    lifecycle: { state: "terminal", outcome: "failed", endedAt: NOW, failureId: UUID_6 },
    completion: { schemaVersion: 1, kind: "failed", expectedVersion: 1, authorizedAt: NOW, failureId: UUID_6,
      claim: { workerId: "worker-1", claimGeneration: 1 } },
  });
  const facts = { ...empty, runs: [run], writeIntents: [intent], failedReadBackWriteAttempts: [intent.currentAttemptId] };
  assert.doesNotThrow(() => assertShutdownResourcesClosed(facts));
  assert.throws(() => assertCredentialCopyResourcesClosed(facts), /credential-maintenance-custody-unproved/u);
  assert.throws(() => assertLogoutResourcesClosed(facts), /credential-maintenance-custody-unproved/u);

  const cancelled = RunRecordSchema.parse({ ...run, completion: undefined,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: NOW } });
  const attempting = WriteIntentRecordSchema.parse(WRITE_INTENT_ATTEMPTING);
  const rechecking = WriteIntentRecordSchema.parse({ ...intent, recheck: {
    nodeId: "termination", commandId: UUID_1, auditId: UUID_6, expectedRunVersion: 1, requestedAt: NOW,
  } });
  const wrongOwner = (fields: Partial<{ runId: string; workflow: string; itemId: string; attempt: number }>) =>
    RunRecordSchema.parse({ ...run, envelope: { ...run.envelope, ...fields } });
  for (const [condition, overrides] of Object.entries({
    "missing authentication": { failedReadBackWriteAttempts: [] },
    "different authenticated attempt": { failedReadBackWriteAttempts: [WriteAttemptIdSchema.parse(UUID_6)] },
    "non-failed terminal outcome": { runs: [cancelled] },
    "unparked intent": { writeIntents: [attempting] },
    "pending recheck": { writeIntents: [rechecking] },
    "different run ID": { runs: [wrongOwner({ runId: UUID_6 })] },
    "different workflow": { runs: [wrongOwner({ workflow: "other-workflow" })] },
    "different item": { runs: [wrongOwner({ itemId: UUID_6 })] },
    "different run attempt": { runs: [wrongOwner({ attempt: run.envelope.attempt + 1 })] },
  })) {
    assert.throws(() => assertShutdownResourcesClosed({ ...facts, ...overrides }), /profile-shutdown-custody-unproved/u, condition);
  }
});

it("accepts shutdown and logout custody for a save proved absent only for its exact ended owner", () => {
  const { writeIntentId, generation } = WRITE_INTENT_ATTEMPTING;
  const intent = WriteIntentRecordSchema.parse({ ...WRITE_INTENT_ATTEMPTING, status: "retryable", resolvedAt: LATEST,
    settlement: { state: "safe-to-retry", writeIntentId, generation, decidedAt: LATEST, evidence: [ABSENCE_1, ABSENCE_2] } });
  assert.ok(intent.status === "retryable");
  const envelope = { ...queued.envelope, workflow: intent.workflowId, itemId: intent.itemId, runId: intent.runId, attempt: intent.runAttempt };
  const cancelled = RunRecordSchema.parse({ ...queued, envelope, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: LATEST } });
  const failed = RunRecordSchema.parse({ ...queued, envelope, version: 2, claimGeneration: 1, updatedAt: LATEST,
    lifecycle: { state: "terminal", outcome: "failed", endedAt: LATEST, failureId: UUID_6 },
    completion: { schemaVersion: 1, kind: "failed", expectedVersion: 1, authorizedAt: LATEST, failureId: UUID_6,
      claim: { workerId: "worker-1", claimGeneration: 1 } } });
  const facts = { ...empty, runs: [cancelled], writeIntents: [intent], provedAbsentWriteAttempts: [intent.currentAttemptId] };
  assert.doesNotThrow(() => assertShutdownResourcesClosed(facts));
  assert.doesNotThrow(() => assertShutdownResourcesClosed({ ...facts, runs: [failed] }));
  assert.throws(() => assertCredentialCopyResourcesClosed(facts), /credential-maintenance-custody-unproved/u);
  assert.doesNotThrow(() => assertLogoutResourcesClosed(facts));
  assert.doesNotThrow(() => assertLogoutResourcesClosed({ ...facts, runs: [failed] }));

  const owner = (fields: object) => RunRecordSchema.parse({ ...cancelled, envelope: { ...envelope, ...fields } });
  const waiting = WriteIntentRecordSchema.parse({ ...WRITE_INTENT_ATTEMPTING, status: "parked", parkedCode: "unknown", message: "Synthetic lost answer",
    authorityReason: deriveWriteAuthorityReason("post-click-verifier-unknown", "probe", "Synthetic lost answer") });
  for (const [condition, overrides] of Object.entries({
    "unreadable save": { unreadableWriteRunIds: [intent.runId] },
    "missing proof": { provedAbsentWriteAttempts: [] },
    "proof of a different attempt": { provedAbsentWriteAttempts: [WriteAttemptIdSchema.parse(UUID_6)] },
    "proof of the other kind": { provedAbsentWriteAttempts: [], failedReadBackWriteAttempts: [intent.currentAttemptId] },
    "paused run": { runs: [RunRecordSchema.parse({ ...paused, envelope })] },
    "queued run": { runs: [RunRecordSchema.parse({ ...queued, envelope })] },
    "missing run": { runs: [] },
    "different run ID": { runs: [owner({ runId: UUID_6 })] },
    "different workflow": { runs: [owner({ workflow: "other-workflow" })] },
    "different item": { runs: [owner({ itemId: UUID_6 })] },
    "different run attempt": { runs: [owner({ attempt: intent.runAttempt + 1 })] },
    "submitting save": { writeIntents: [WriteIntentRecordSchema.parse(WRITE_INTENT_ATTEMPTING)] },
    "waiting save": { writeIntents: [waiting] },
  })) {
    assert.throws(() => assertLogoutResourcesClosed({ ...facts, ...overrides }), /credential-maintenance-custody-unproved/u, condition);
    assert.throws(() => assertShutdownResourcesClosed({ ...facts, ...overrides }), /profile-shutdown-custody-unproved/u, condition);
  }
});

it("accepts shutdown custody for a recorded ending only on its exact paused run", () => {
  const intent = WriteIntentRecordSchema.parse({ ...WRITE_INTENT_ATTEMPTING, status: "parked", parkedCode: "unknown", message: "Synthetic lost answer",
    authorityReason: deriveWriteAuthorityReason("post-click-verifier-unknown", "probe", "Synthetic lost answer"),
    recheck: { nodeId: "termination", commandId: UUID_1, auditId: UUID_6, expectedRunVersion: 1, requestedAt: NOW } });
  assert.ok(intent.status === "parked");
  const { recheck: _recheck, ...unanswered } = intent;
  const envelope = { ...queued.envelope, workflow: intent.workflowId, itemId: intent.itemId, runId: intent.runId, attempt: intent.runAttempt };
  const owner = (fields: object) => RunRecordSchema.parse({ ...paused, envelope: { ...envelope, ...fields } });
  const proof = { runId: intent.runId, writeIntentId: intent.writeIntentId, currentAttemptId: intent.currentAttemptId };
  const facts = { ...empty, runs: [owner({})], writeIntents: [intent], recordedEndingWriteAttempts: [proof] };
  assert.doesNotThrow(() => assertShutdownResourcesClosed(facts));
  assert.throws(() => assertCredentialCopyResourcesClosed(facts), /credential-maintenance-custody-unproved/u);
  assert.throws(() => assertLogoutResourcesClosed(facts), /credential-maintenance-custody-unproved/u);

  for (const [condition, overrides] of Object.entries({
    "missing proof": { recordedEndingWriteAttempts: [] },
    "proof of a different attempt": { recordedEndingWriteAttempts: [{ ...proof, currentAttemptId: WriteAttemptIdSchema.parse(UUID_6) }] },
    "proof of a different run": { recordedEndingWriteAttempts: [{ ...proof, runId: RunIdSchema.parse(UUID_6) }] },
    "proof of a different intent": { recordedEndingWriteAttempts: [{ ...proof, writeIntentId: WriteIntentIdSchema.parse(UUID_6) }] },
    "proof of the other kind": { recordedEndingWriteAttempts: [], failedReadBackWriteAttempts: [intent.currentAttemptId] },
    "queued run": { runs: [RunRecordSchema.parse({ ...queued, envelope })] },
    "missing run": { runs: [] },
    "different run ID": { runs: [owner({ runId: UUID_6 })] },
    "different workflow": { runs: [owner({ workflow: "other-workflow" })] },
    "different item": { runs: [owner({ itemId: UUID_6 })] },
    "different run attempt": { runs: [owner({ attempt: intent.runAttempt + 1 })] },
    "unanswered save": { writeIntents: [WriteIntentRecordSchema.parse(unanswered)] },
    "submitting save": { writeIntents: [WriteIntentRecordSchema.parse(WRITE_INTENT_ATTEMPTING)] },
  })) {
    assert.throws(() => assertShutdownResourcesClosed({ ...facts, ...overrides }), /profile-shutdown-custody-unproved/u, condition);
  }
});

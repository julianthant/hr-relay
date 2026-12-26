import assert from "node:assert/strict";
import { it } from "vitest";
import { decisionAnswerer, settledSaveDecisions } from "../../../../src/backend/runs/decisions/decision-answer.js";
import { RunDecisionWireSchema } from "../../../../src/models/dashboard/run-decision.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { CommandAuditRecordSchema, CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { deriveWriteAuthorityReason } from "../../../../src/rules/write-safety/write-authority-reason.js";
import { WriteAttemptRecordSchema, WriteIntentRecordSchema, deriveIdempotencyKeyDigest, deriveWriteBindingProofDigest, type WriteIntentRecord } from "../../../../src/rules/write-safety/write-safety.js";
import { NOW, SUBJECT_PROOF } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { runRecordOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";

function fixture(assistant: boolean, offset = 0) {
  const run = RunRecordSchema.parse(runRecordOf({ seed: 1, version: 8, lifecycle: { state: "queued" } }));
  const { runId, itemId, attempt, workflow } = run.envelope;
  const writeIntentId = uuidOf(11 + offset), writeAttemptId = uuidOf(12 + offset), auditId = uuidOf(13 + offset), commandId = uuidOf(14 + offset);
  const check = { runId: uuidOf(15), day: "2026-10-12", version: 2, resultDigest: "a".repeat(64) };
  const bindingProof = { ...SUBJECT_PROOF, runId, attempt };
  const bindingProofDigest = deriveWriteBindingProofDigest(bindingProof);
  const idempotencyKey = `synthetic-termination-${offset}`, idempotencyKeyDigest = deriveIdempotencyKeyDigest("ucpath", idempotencyKey);
  const parked = { parkedCode: "unknown", message: "The write outcome is unknown.",
    authorityReason: deriveWriteAuthorityReason("post-fence-commit-exception", "exception", "synthetic") };
  const requested = WriteIntentRecordSchema.parse({ ...parked, status: "parked",
    writeIntentId, workflowId: workflow, itemId, taskId: "ucpath/create-termination", system: "ucpath", idempotencyKey, idempotencyKeyDigest,
    currentAttemptId: writeAttemptId, generation: 1, runId, runAttempt: attempt, bindingProof, bindingProofDigest,
    fencedAt: NOW, version: 4, createdAt: NOW, updatedAt: NOW,
    recheck: { nodeId: "terminate", commandId, auditId, requestedAt: NOW, expectedRunVersion: 6, transactionId: "T1234567" } });
  const started = WriteAttemptRecordSchema.parse({ writeAttemptId, writeIntentId, generation: 1, runId, runAttempt: attempt,
    leaseId: bindingProof.leaseId, bindingProof, bindingProofDigest, fencedAt: NOW, recordedAt: NOW,
    outcome: { state: "parked", code: parked.parkedCode, message: parked.message, authorityReason: parked.authorityReason } });
  const command = CommandRequestSchema.parse({ commandId, requestedAt: NOW, requestedBy: "local-operator", source: assistant ? "assistant" : "run-detail",
    family: "run", type: "recheck-write", target: { runId, expectedVersion: 6, writeIntentId, writeAttemptId, intentGeneration: 1, bindingProofDigest },
    payload: { occurrenceKeyDigest: idempotencyKeyDigest, transactionId: "T1234567", ...(assistant ? { assistantEvidence: check } : {}) } });
  const target = { family: "run", runId };
  const audit = CommandAuditRecordSchema.parse({ auditId, request: command, result: { commandId, state: "applied", affectedTargets: [target] },
    completedAt: NOW, versionChanges: [{ target, before: 6, after: 7 }], affectedDependencyIds: [], writeResolution: requested });
  assert.ok(requested.status === "parked");
  const { parkedCode: _code, message: _message, authorityReason: _reason, recheck: _request, ...base } = requested;
  const confirmedAt = new Date(Date.parse(NOW) + 1_000).toISOString();
  const committed = WriteIntentRecordSchema.parse({ ...base, status: "committed", version: requested.version + 1, updatedAt: confirmedAt, confirmedAt,
    completionProof: { schemaHash: "b".repeat(64), value: { transactionId: "T1234567" } },
    resolution: { commandId, auditId, writeIntentId, writeAttemptId, generation: 1, bindingProofDigest, idempotencyKeyDigest,
      runId, runAttempt: attempt, expectedRunVersion: 6, decision: "present", resolvedAt: confirmedAt } });
  let current: WriteIntentRecord = requested;
  const repos = {
    writeIntents: { listByRun: () => [current], getPublication: () => ({ timeline: { eventId: commandId } }) },
    timelineEvents: { get: () => ({ cursor: 1 + offset }) }, writeAttempts: { get: () => started },
    commands: { get: () => command }, commandAudits: { get: () => audit },
  };
  return { run, repos, check, confirmedAt, commit() { current = committed; } };
}

it("projects the assistant answer and the check run only after the audited verifier settlement", () => {
  const f = fixture(true);
  assert.deepEqual(settledSaveDecisions(f.repos, f.run, () => "Fixture Operator"), []);
  f.commit();
  const decision = RunDecisionWireSchema.parse(settledSaveDecisions(f.repos, f.run, () => "Fixture Operator")[0]?.decision);
  assert.deepEqual(decision.answer, { optionId: "saved", label: "Saved in UCPath · T1234567", at: f.confirmedAt,
    actor: { kind: "assistant", onBehalfOf: { name: "Fixture Operator" } }, evidence: { runId: f.check.runId, day: f.check.day } });
});

it("keeps a manual recheck's operator attribution without any assistant evidence", () => {
  const f = fixture(false);
  f.commit();
  const [settled] = settledSaveDecisions(f.repos, f.run, () => "Fixture Operator");
  assert.ok(settled);
  assert.equal(settled.id, f.repos.commands.get().commandId);
  assert.equal(settled.decision.options[0]?.hint, "The operator answered Saved. Relay verified the selected transaction number.");
  assert.equal(settled.decision.answer?.label, "Saved in UCPath · T1234567");
  assert.equal(settled.decision.answer?.evidence, undefined);
  const command = f.repos.commands.get();
  const answer = decisionAnswerer(f.repos.commands, () => "Fixture Operator")(command.commandId, { id: "saved", label: "Saved in UCPath" }, f.confirmedAt);
  assert.deepEqual(answer.actor, { kind: "person", name: "Fixture Operator" });
  assert.equal(answer.evidence, undefined);
});


it("retains both answers in settlement order with distinct timeline identities", () => {
  const first = fixture(true);
  const second = fixture(false, 10);
  first.commit();
  second.commit();
  const both = [second.repos, first.repos];
  const repos = {
    writeIntents: {
      listByRun: () => both.flatMap(repo => repo.writeIntents.listByRun()),
      getPublication: (id: string) => both.find(repo => repo.writeIntents.listByRun()[0]?.writeIntentId === id)?.writeIntents.getPublication(),
    },
    commands: { get: (id: string) => both.map(repo => repo.commands.get()).find(command => command.commandId === id) },
    commandAudits: { get: (id: string) => both.map(repo => repo.commandAudits.get()).find(audit => audit.auditId === id) },
    writeAttempts: { get: (id: string) => both.map(repo => repo.writeAttempts.get()).find(attempt => attempt.writeAttemptId === id) },
    timelineEvents: { get: (id: string) => both.find(repo => repo.commands.get().commandId === id)?.timelineEvents.get() },
  };
  const settled = settledSaveDecisions(repos, first.run, () => "Fixture Operator");
  assert.deepEqual(settled.map(({ id, order }) => [id, order]), [
    [first.repos.commands.get().commandId, 1], [second.repos.commands.get().commandId, 11],
  ]);
});

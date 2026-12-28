import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { RunRecordSchema, runClaim, type RunRecord } from "../../../../src/models/run/record.js";
import { CommandAuditRecordSchema, CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { WriteAttemptRecordSchema, WriteIntentRecordSchema, deriveIdempotencyKeyDigest,
  deriveWriteAuthorityReason, deriveWriteBindingProofDigest, type WriteIntentRecord } from "../../../../src/rules/write-safety/write-safety.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { fenceWriteFixture } from "../../../support/helpers/write-fence-fixture.js";
import { SUBJECT_PROOF } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { TERMINATION_IDEMPOTENCY_KEY, TERMINATION_NODE,
  compositionNode, compositionQueuedRun } from "../../../support/helpers/separations-composition-fixtures.js";

type Parked = Extract<WriteIntentRecord, { status: "parked" }>;
const reason = deriveWriteAuthorityReason("recovery-probe-unknown", "probe", "synthetic parked write");
const message = "Synthetic write outcome unknown.";

export function parkedSaveFixture(at: string, options: Readonly<{ taskId?: string; omitSweep?: boolean;
  config?: Readonly<{ configSnapshotId: string; configFingerprint: string }> }> = {}) {
  const taskId = options.taskId ?? "ucpath/create-termination";
  const queued = RunRecordSchema.parse(compositionQueuedRun());
  const runId = randomUUID(), writeIntentId = randomUUID(), writeAttemptId = randomUUID();
  const { workflow, attempt } = queued.envelope;
  const envelope = { ...queued.envelope, ...options.config, runId, itemId: randomUUID(), traceId: `sp-100000-${runId.slice(0, 4)}`, enqueuedAt: at,
    ...(options.omitSweep === true ? { stepOmissions: [{ step: "pending-termination", facts: {} }] } : {}) };
  const run = RunRecordSchema.parse({ ...queued, envelope, createdAt: at, updatedAt: at, version: 8, claimGeneration: 2,
    lifecycle: { state: "parked-write", writeIntentId, intentGeneration: 1, parkedAt: at, code: "unknown", message } });
  const bindingProof = { ...SUBJECT_PROOF, proofId: randomUUID(), runId, attempt, taskId, observedAt: at,
    afterPrepareSpanPath: `${envelope.traceId}/${TERMINATION_NODE}/prepare` };
  const bindingProofDigest = deriveWriteBindingProofDigest(bindingProof);
  const idempotencyKey = options.taskId === undefined ? TERMINATION_IDEMPOTENCY_KEY : `ucpath:synthetic-other-task|${runId}`;
  const intent = WriteIntentRecordSchema.parse({ writeIntentId, workflowId: workflow, itemId: envelope.itemId, taskId, system: "ucpath",
    idempotencyKey, idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", idempotencyKey),
    currentAttemptId: writeAttemptId, generation: 1, runId, runAttempt: attempt, bindingProof, bindingProofDigest,
    fencedAt: at, version: 5, createdAt: at, updatedAt: at, status: "parked", parkedCode: "unknown", message, authorityReason: reason });
  assert.ok(intent.status === "parked");
  const writeAttempt = WriteAttemptRecordSchema.parse({ writeAttemptId, writeIntentId, generation: 1, runId, runAttempt: attempt,
    leaseId: bindingProof.leaseId, bindingProof, bindingProofDigest, fencedAt: at, recordedAt: at,
    outcome: { state: "parked", code: "unknown", message, authorityReason: reason } });
  return { run, intent, writeAttempt };
}

export function seedParkedSave(database: AuthorityDatabase, path: string, fixture: ReturnType<typeof parkedSaveFixture>) {
  const { run, intent, writeAttempt } = fixture;
  const at = intent.updatedAt;
  testAdmittedWorker(database, manualClock(new Date(at)), { path, workflow: run.envelope.workflow,
    poolIndex: 1, browserSystems: ["ucpath", "kuali", "new-kronos"] });
  return database.withAuthorityTransaction(repositories => {
    const queued = RunRecordSchema.parse({ ...run, version: 1, claimGeneration: 0, lifecycle: { state: "queued" } });
    assert.equal(repositories.runs.enqueue(queued).state, "inserted");
    const { parkedCode: _code, message: _message, authorityReason: _reason, ...base } = intent;
    const fenced = fenceWriteFixture(database, {
      intent: { ...base, status: "attempting", version: 1 },
      attempt: { ...writeAttempt, outcome: { state: "attempting" } },
    });
    assert.equal(fenced.state, "fenced");
    const running = repositories.runs.get(run.envelope.runId);
    assert.ok(running);
    const held = runClaim(running);
    assert.ok(held);
    const claim = { workerId: held.workerId, claimGeneration: held.claimGeneration };
    repositories.writeIntents.parkAttempt({ writeIntentId: intent.writeIntentId, generation: intent.generation,
      expectedVersion: 1, code: "unknown", message, authorityReason: reason, now: at });
    assert.equal(repositories.runs.transition({ runId: run.envelope.runId, expectedVersion: running.version,
      claim, now: at, lifecycle: run.lifecycle }).state, "applied");
    const storedRun = repositories.runs.get(run.envelope.runId);
    const storedIntent = repositories.writeIntents.get(intent.writeIntentId);
    const storedAttempt = repositories.writeAttempts.get(writeAttempt.writeAttemptId);
    assert.ok(storedRun?.lifecycle.state === "parked-write" && storedIntent?.status === "parked");
    assert.ok(storedAttempt?.outcome.state === "parked");
    return { run: storedRun, intent: storedIntent, writeAttempt: storedAttempt };
  });
}

export function retainSelection(repositories: Pick<AuthorityRepositories, "commands" | "commandAudits">, { run, intent }: { run: RunRecord; intent: Parked },
  transactionId: string, options: Readonly<{ source?: "dashboard"; writeAttemptId?: string; rejected?: true; current?: true }> = {}) {
  const commandId = randomUUID(), auditId = randomUUID(), at = intent.updatedAt;
  const expectedVersion = options.current === true ? run.version : run.version - 2;
  const writeAttemptId = options.writeAttemptId ?? intent.currentAttemptId;
  const command = CommandRequestSchema.parse({ commandId, requestedAt: at, requestedBy: "local-operator", source: options.source ?? "run-detail",
    family: "run", type: "recheck-write", target: { runId: intent.runId, expectedVersion, writeIntentId: intent.writeIntentId,
      intentGeneration: intent.generation, writeAttemptId, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest, transactionId } });
  const target = { family: "run", runId: intent.runId };
  const recheck = { nodeId: String(compositionNode(TERMINATION_NODE).id), commandId, auditId, transactionId, requestedAt: at, expectedRunVersion: expectedVersion };
  repositories.commands.insert(command);
  repositories.commandAudits.insert(CommandAuditRecordSchema.parse({ auditId, request: command, completedAt: at, affectedDependencyIds: [],
    ...(options.rejected === true ? { result: { state: "rejected", commandId, code: "invalid-state", message }, versionChanges: [] }
      : { result: { state: "applied", commandId, affectedTargets: [target] },
        versionChanges: [{ target, before: expectedVersion, after: expectedVersion + 1 }],
        writeResolution: { ...intent, currentAttemptId: writeAttemptId, version: intent.version + (options.current === true ? 1 : -1), recheck } }),
  }));
  return recheck;
}

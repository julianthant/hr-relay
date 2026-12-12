import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { AuthorityRepositories } from "../../../../src/backend/storage/sqlite/authority-repositories.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { deriveSchemaHash } from "../../../../src/models/validation/schema-bound-value.js";
import { CommandAuditRecordSchema, CommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { TransactionOutcomeSchema } from "../../../../src/rules/write-safety/write-safety-primitives.js";
import { WriteAttemptRecordSchema, WriteIntentRecordSchema, deriveIdempotencyKeyDigest,
  deriveWriteAuthorityReason, deriveWriteBindingProofDigest, type WriteIntentRecord } from "../../../../src/rules/write-safety/write-safety.js";
import { taskImplFingerprint } from "../../../../src/workflow-kit/fingerprints.js";
import { descriptorRuntimeNodes } from "../../../../src/workflow-kit/workflow.js";
import { separationsDescriptor } from "../../../support/helpers/registered-workflows.js";
import { CURRENT_SEPARATIONS_RESULT, seedSeparationsRunAuthority } from "../../../support/fixtures/integration/separations-run-fixtures.js";
import { SUBJECT_PROOF } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { COMPOSITION_SCOPE_OUTPUTS, SWEEP_NODE, TERMINATION_IDEMPOTENCY_KEY, TERMINATION_NODE,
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
  seedSeparationsRunAuthority(database, path, run, undefined);
  using raw = new DatabaseSync(path);
  raw.exec("BEGIN IMMEDIATE");
  raw.prepare(`INSERT INTO write_intents
    (id,system,idempotency_key,idempotency_key_digest,status,generation,run_id,payload_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(intent.writeIntentId, intent.system, intent.idempotencyKey, intent.idempotencyKeyDigest, intent.status,
    intent.generation, intent.runId, canonicalJsonStringify(intent), intent.createdAt, intent.updatedAt);
  raw.prepare(`INSERT INTO write_attempts (id,intent_id,generation,run_id,payload_json,created_at) VALUES (?,?,?,?,?,?)`)
    .run(writeAttempt.writeAttemptId, writeAttempt.writeIntentId, writeAttempt.generation, writeAttempt.runId,
      canonicalJsonStringify(writeAttempt), writeAttempt.recordedAt);
  raw.exec("COMMIT");
}

export function seedTerminationDependencies(repositories: Pick<AuthorityRepositories, "runCheckpoints">, run: RunRecord,
  sweep: "matching" | "mismatching" | "omitted") {
  const { envelope, claimGeneration } = run;
  for (const node of descriptorRuntimeNodes(separationsDescriptor)) {
    const id = String(node.id);
    const base = { workflowId: envelope.workflow, itemId: envelope.itemId, nodeId: id, attempt: envelope.attempt,
      claimGeneration, runId: envelope.runId, descriptorVersion: envelope.descriptorVersion, contractFingerprint: envelope.contractFingerprint,
      provenance: [], writtenAt: run.createdAt };
    if (node.kind === "task" && (id === "approval" || id === "termination-type" || id === "employment" || id === "dates")) {
      repositories.runCheckpoints.insert({ ...base, implFingerprint: taskImplFingerprint(node.uses),
        output: { schemaHash: deriveSchemaHash(node.uses.output, "output"), value: COMPOSITION_SCOPE_OUTPUTS[id] } });
    }
    if (node.kind !== "transaction" || id !== SWEEP_NODE || sweep === "omitted") continue;
    const sweepResult = CURRENT_SEPARATIONS_RESULT.pendingSweep;
    assert.ok("proof" in sweepResult);
    const { proof } = sweepResult;
    repositories.runCheckpoints.insert({ ...base, implFingerprint: taskImplFingerprint(node.commit.uses),
      output: { schemaHash: deriveSchemaHash(TransactionOutcomeSchema, "output"), value: TransactionOutcomeSchema.parse({
        disposition: "committed", proofSource: "normal-output", confirmedAt: run.createdAt,
        proof: { schemaHash: deriveSchemaHash(node.commit.uses.writeSafety.completion.proofSchema, "output"), value: proof },
        output: { schemaHash: sweep === "mismatching" ? "a".repeat(64) : deriveSchemaHash(node.commit.uses.output, "output"),
          value: { cleared: proof } },
      }) } });
  }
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

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { readRelayFilingEvidence } from "../../../src/backend/assistant/onbase-filing-evidence.js";
import { ConfirmationPublicationSchema, confirmedOperationTimeline, type ConfirmationPublication } from "../../../src/models/events/confirmed-operation.js";
import { RunRecordSchema, type RunRecord } from "../../../src/models/run/record.js";
import { ONBASE_EXAMPLE_INPUT, ONBASE_EXAMPLE_PROOF, OnbaseImportOutputSchema,
  OnbaseSavedDocumentSchema, OnbaseTargetSchema, onbaseImportKey } from "../../../src/models/systems/onbase/import-document.js";
import { OnbaseCommitImport } from "../../../src/models/systems/onbase/upload-import.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import { RunCheckpointRecordSchema, type RunCheckpointRecord } from "../../../src/models/workflow/checkpoint.js";
import { EidSchema, PositiveIntSchema, TaskIdSchema, WriteAttemptIdSchema } from "../../../src/rules/identity/ids.js";
import { LedgerEntryPayloadSchema, WriteCommittedSpanOutboxPayloadSchema } from "../../../src/rules/runs/ledger.js";
import { deriveIdempotencyKeyDigest, deriveWriteBindingProofDigest, deriveWriteAuthorityReason,
  WriteIntentRecordSchema, type WriteIntentRecord } from "../../../src/rules/write-safety/write-safety.js";
import { COMMITTED_OUTCOME, LEDGER_PAYLOAD, SUBJECT_PROOF, SPAN_OUTBOX_PAYLOAD, NOW, LATER, HASH_A } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { personLookupQueuedRun } from "../../support/helpers/phase1f-executor-harness.js";

const EID = String(10_990_001), OTHER = String(10_990_002);
const proof = (ucpathId: string) => ({ schemaHash: deriveSchemaHash(OnbaseSavedDocumentSchema, "output"), value: { ...ONBASE_EXAMPLE_PROOF, ucpathId } });

function filingRun(value: unknown): RunRecord {
  const base = RunRecordSchema.parse(personLookupQueuedRun({ runId: randomUUID(), itemId: randomUUID(), dryRun: false }));
  return RunRecordSchema.parse({ ...base, envelope: { ...base.envelope, workflow: "onbase" },
    input: { ...base.input, parsed: { ...base.input.parsed, value, protectedBindings: [] } } });
}
const filingFor = (ucpathId: string) => filingRun({ ...ONBASE_EXAMPLE_INPUT, ucpathId });

function committed(run: RunRecord, eid = EID) {
  const { runId, itemId, attempt, workflow } = run.envelope;
  const bindingProof = { ...SUBJECT_PROOF, runId, attempt, taskId: OnbaseCommitImport.id };
  const idempotencyKey = onbaseImportKey({ ...ONBASE_EXAMPLE_INPUT, ucpathId: EidSchema.parse(eid) });
  const intent = WriteIntentRecordSchema.parse({ writeIntentId: randomUUID(), currentAttemptId: randomUUID(),
    workflowId: workflow, itemId, runId, runAttempt: attempt, taskId: OnbaseCommitImport.id, system: "onbase",
    idempotencyKey, idempotencyKeyDigest: deriveIdempotencyKeyDigest("onbase", idempotencyKey),
    bindingProof, bindingProofDigest: deriveWriteBindingProofDigest(bindingProof), generation: 1, status: "committed",
    completionProof: proof(eid), fencedAt: NOW, confirmedAt: LATER, createdAt: NOW, updatedAt: LATER, version: 2 });
  assert.equal(intent.status, "committed");
  return intent;
}

function publicationFor(run: RunRecord, intent: ReturnType<typeof committed>, proofSource = "normal-output", completionKind = "upload-verify") {
  const { envelope } = run;
  const ledger = LedgerEntryPayloadSchema.parse({ ...LEDGER_PAYLOAD, workflowId: intent.workflowId, itemId: intent.itemId,
    system: intent.system, runId: intent.runId, traceId: envelope.traceId, attempt: intent.runAttempt,
    writeIntentId: intent.writeIntentId, intentGeneration: intent.generation, idempotencyKey: intent.idempotencyKey,
    idempotencyKeyDigest: intent.idempotencyKeyDigest, bindingProofDigest: intent.bindingProofDigest,
    completionKind, proofSource, proof: intent.completionProof });
  const outcome = { ...COMMITTED_OUTCOME, proofSource, proof: ledger.proof,
    output: { schemaHash: deriveSchemaHash(OnbaseImportOutputSchema, "output"), value: { savedDocument: ledger.proof.value } } };
  const span = WriteCommittedSpanOutboxPayloadSchema.parse({ ...SPAN_OUTBOX_PAYLOAD, ...Object.fromEntries(
    Object.entries(ledger).filter(([key]) => key in SPAN_OUTBOX_PAYLOAD)), outcome });
  const checkpoint = RunCheckpointRecordSchema.parse({ workflowId: ledger.workflowId, itemId: ledger.itemId,
    runId: ledger.runId, attempt: ledger.attempt, nodeId: "import-document", claimGeneration: 1,
    output: { schemaHash: HASH_A, value: outcome }, descriptorVersion: 1, contractFingerprint: HASH_A, implFingerprint: HASH_A,
    provenance: [], writtenAt: LATER });
  return ConfirmationPublicationSchema.parse({ format: 1, ledger, span, checkpoint,
    timeline: confirmedOperationTimeline({ ledger, span, checkpoint, writeAttemptId: intent.currentAttemptId, recordedAt: LATER }) });
}

function sourceFor(run: RunRecord, publication: ConfirmationPublication) {
  return RunCheckpointRecordSchema.parse({ ...publication.checkpoint, nodeId: "source-page", writtenAt: NOW,
    output: { schemaHash: deriveSchemaHash(OnbaseTargetSchema, "output"),
      value: { ...OnbaseTargetSchema.parse({ ...OnbaseTargetSchema.omit({ pageSha256: true }).parse(run.input.parsed.value), pageSha256: ONBASE_EXAMPLE_PROOF.pageSha256 }) } } });
}

function evidenceOf(run: RunRecord, intents: readonly WriteIntentRecord[], publication?: ConfirmationPublication, checkpoint?: RunCheckpointRecord) {
  return readRelayFilingEvidence([run], { writeIntents: { listByRun: () => intents, getPublication: () => publication },
    runCheckpoints: { get: () => checkpoint } }, new Set([EID])).get(EID)?.state;
}

it("counts only a confirmed normal Import with the exact source page", () => {
  const run = filingFor(EID), intent = committed(run), publication = publicationFor(run, intent), source = sourceFor(run, publication);
  assert.equal(evidenceOf(run, [intent], publication, source), "found");
  assert.equal(evidenceOf(run, [intent]), "uncertain");
  assert.equal(evidenceOf(run, [intent], publication), "uncertain");
  const foreign = filingFor(EID), foreignPublication = publicationFor(foreign, committed(foreign));
  assert.equal(evidenceOf(run, [intent], foreignPublication, source), "failed");
  const changedPage = { ...OnbaseTargetSchema.omit({ pageSha256: true }).parse(run.input.parsed.value), pageSha256: HASH_A };
  assert.equal(evidenceOf(run, [intent], publication, { ...source, output: { ...source.output, value: changedPage } }), "uncertain");
  assert.equal(evidenceOf(run, [intent], publicationFor(run, intent, "recovery-probe"), source), "uncertain");
  assert.equal(evidenceOf(run, [intent], publicationFor(run, intent, "normal-output", "receipt"), source), "failed");
  assert.equal(evidenceOf(run, [{ ...intent, runAttempt: PositiveIntSchema.parse(intent.runAttempt + 1) }], publication, source), "failed");
  assert.equal(evidenceOf(run, [{ ...intent, currentAttemptId: WriteAttemptIdSchema.parse(randomUUID()) }], publication, source), "failed");
  assert.equal(evidenceOf(run, [{ ...intent, completionProof: proof(OTHER) }], publication, source), "failed");
  assert.equal(evidenceOf(run, [{ ...intent, completionProof: { ...proof(EID), value: { documentId: "0" } } }]), "failed");
  assert.equal(evidenceOf(run, [{ ...intent, taskId: TaskIdSchema.parse("ucpath/save-contact") }], publication, source), undefined);
  assert.equal(evidenceOf(run, [], publication, source), undefined);
  assert.equal(evidenceOf(RunRecordSchema.parse({ ...run, version: 2, claimGeneration: 1, updatedAt: LATER,
    lifecycle: { state: "terminal", outcome: "done", endedAt: LATER },
    completion: { kind: "done", schemaVersion: 1, resultDigest: HASH_A, expectedVersion: 1, authorizedAt: LATER,
      claim: { workerId: "fixture-worker", claimGeneration: 1 } } }), []), "uncertain");
});

it("does not count an observation of an already-present document or an unresolved Import", () => {
  const run = filingFor(EID), intent = committed(run);
  const { currentAttemptId, runId, runAttempt, bindingProof, bindingProofDigest, fencedAt, completionProof, confirmedAt, ...identity } = intent;
  const observed = WriteIntentRecordSchema.parse({ ...identity, status: "observed-present", observedProof: completionProof, observedAt: confirmedAt });
  assert.equal(evidenceOf(run, [observed]), "uncertain");
  const attempting = WriteIntentRecordSchema.parse({ ...identity, currentAttemptId, runId, runAttempt, bindingProof, bindingProofDigest, fencedAt, status: "attempting" });
  assert.equal(evidenceOf(run, [attempting]), "uncertain");
  const parked = WriteIntentRecordSchema.parse({ ...attempting, status: "parked", parkedCode: "unknown", message: "Fixture",
    authorityReason: deriveWriteAuthorityReason("recovery-probe-unknown", "probe", "Fixture") });
  assert.equal(evidenceOf(run, [parked]), "uncertain");
  const retryable = WriteIntentRecordSchema.parse({ ...attempting, status: "retryable", resolvedAt: LATER,
    settlement: { state: "operator-confirmed-absent", writeIntentId: intent.writeIntentId, generation: 1, operator: "local-operator", confirmedAt: LATER } });
  assert.equal(evidenceOf(run, [retryable]), undefined);
});

it("keeps the strongest evidence per employee and ignores dry runs and unrequested employees", () => {
  const pending = filingFor(EID), filed = filingFor(EID), other = filingFor(OTHER), preview = filingFor(EID);
  const intent = committed(filed), publication = publicationFor(filed, intent);
  const byRun = new Map<string, WriteIntentRecord[]>([[pending.envelope.runId, [committed(pending)]], [filed.envelope.runId, [intent]], [other.envelope.runId, [committed(other, OTHER)]]]);
  const read = (runs: readonly RunRecord[]) => readRelayFilingEvidence(runs, {
    writeIntents: { listByRun: id => byRun.get(id) ?? [intent], getPublication: id => id === intent.writeIntentId ? publication : undefined },
    runCheckpoints: { get: () => sourceFor(filed, publication) },
  }, new Set([EID]));
  const evidence = read([pending, filed, filed, other]);
  assert.deepEqual([...evidence.keys()], [EID]);
  assert.equal(evidence.get(EID)?.state, "found");
  assert.equal(evidence.get(EID)?.run.envelope.runId, filed.envelope.runId);
  assert.equal(read([filed, pending]).get(EID)?.run.envelope.runId, filed.envelope.runId);
  assert.equal(read([{ ...preview, envelope: { ...preview.envelope, dryRun: true } }]).size, 0);
});

it("refuses to answer from a filing run whose employee cannot be read", () => {
  assert.throws(() => evidenceOf(filingRun({ ucpathId: EID }), []), /ASSISTANT_READ_UNAVAILABLE/u);
});

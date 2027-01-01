import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "vitest";
import { z } from "zod";
import { buildRunResult } from "../../../../src/backend/runs/lifecycle/run-result.js";
import {
  deriveRunEvidenceReceipt,
  ensureRunEvidenceReceipt,
  ReceiptWriteCompletionAuthorityUnavailableError,
  type EvidenceReceiptStore,
} from "../../../../src/backend/runs/provenance/evidence-receipt.js";
import { transactionCheckpointProvenance } from "../../../../src/backend/runs/provenance/task-provenance.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import { createWriteSequencer } from "../../../../src/backend/runtime/writes/write-sequencer.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { deriveCheckpointOutputDigest } from "../../../../src/models/run/result.js";
import { RunEvidenceReceiptSchema, type RunEvidenceReceipt } from "../../../../src/models/trust/evidence.js";
import { deriveEvidenceEntryId } from "../../../../src/models/trust/evidence-identity.js";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { RunIdSchema, TraceIdSchema } from "../../../../src/rules/identity/ids.js";
import { LedgerEntryPayloadSchema } from "../../../../src/rules/runs/ledger.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { TransactionOutcomeSchema } from "../../../../src/rules/write-safety/write-safety.js";
import { defineWorkflowRole } from "../../../../src/workflow-kit/validation/module-role.js";
import { compileWorkflow, defineWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { registration as separations } from "../../../../src/workflows/separations/index.js";
import { kualiReceiptEvidence } from "../../../support/fixtures/kuali-receipt-fixture.js";
import {
  absentProbeEvidence, WRITE_FIXTURE_EID, WriteFixturePrepare, WriteFixtureSaveCommit, WriteFixtureVerify,
} from "../../../support/fixtures/write-sequencer-contracts.js";
import { buildWriteFixtureRegistry, createWriteFixtureWorld, writeFixtureSessions } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { createCapabilityWiringTestWorld } from "../../../support/helpers/backend/capability-wiring-world.js";
import { canonicalChildExecution } from "../../../support/helpers/backend/canonical-child-execution.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { trustWorld } from "../../../support/helpers/backend/trust-authority-fixture.js";
import { personLookupDescriptor, separationsKualiFinalizationDescriptor } from "../../../support/helpers/registered-workflows.js";

function receiptWriteProof(receipt: RunEvidenceReceipt) {
  const proof = receipt.actions.find(action => action.proved !== undefined)?.proved;
  assert.ok(proof);
  return proof;
}

it("reopens a later run's receipt with the completion kind of the write it reused", async () => {
  const world = createRunExecutorTestWorld();
  try {
    const input = z.strictObject({ name: z.string().min(1) });
    const output = z.strictObject({ done: z.literal(true) });
    const { definition, descriptor } = compileWorkflow(defineWorkflow({
      id: "wiring-projection", version: 1, code: "rwr", label: "Reused write receipt", icon: "Search",
      category: "operations", input, canonicalInput: defineCanonicalInput(input, input, [{ name: "Fixture subject" }]), inputSubject: "name",
      surface: { shape: "single" }, enqueue: "reject-active", actions: STANDARD_WORKFLOW_ACTIONS, surfaces: {}, details: [],
      identity: { matchKey: value => value.name }, presentation: { title: () => "Reused write receipt" },
      scenarios: ["write-fixture/happy"], role: defineWorkflowRole({ kind: "standalone" }),
      steps: ({ transaction, result }) => {
        const save = transaction({ id: "save", label: "Save", prepare: WriteFixturePrepare, commit: WriteFixtureSaveCommit,
          dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 30_000 }, [], {
          prepareBind: () => ({ eid: WRITE_FIXTURE_EID }), commitBind: () => ({ eid: WRITE_FIXTURE_EID }),
        });
        return { steps: [[{ key: "save", label: "Save" }, [save]]], result: result(output, [save], () => ({ done: true as const })) };
      },
    }));
    const driver = createWriteFixtureWorld();
    const stores = buildWriteFixtureRegistry(driver);
    const { deps, authority: { database, path, clock } } = await world.executorHarness({ descriptor, stores, sessions: writeFixtureSessions(driver) });
    const sequencer = createWriteSequencer({ ...deps, authority: database, ids: { uuid: randomUUID }, operator: "local-operator" });
    const execution = canonicalChildExecution({ ...deps, writeSequencer: sequencer }, database, path,
      id => id === descriptor.id ? descriptor : undefined);
    driver.probeResults.push(absentProbeEvidence(clock.now().toISOString()));
    driver.verifyResults.push(WriteFixtureVerify.example);

    const start = (name: string) => execution.start(descriptor, { name }, { dryRun: false });
    const original = start("original item");
    assert.equal((await execution.execute(original, world.SIGNAL)).outcomes.at(-1)?.state, "done");
    const receipts = createReceiptService({ database, runReader: execution.lifecycle, descriptors: [descriptor] });
    const originalReceipt = receipts.ensureReceipt(original.envelope.runId);
    assert.equal(receiptWriteProof(originalReceipt).completion, "save-verify");

    const later = start("later item");
    assert.notEqual(later.envelope.itemId, original.envelope.itemId);
    const settled = await execution.execute(later, world.SIGNAL);
    assert.equal(settled.outcomes.at(-1)?.state, "done");
    assert.equal(driver.events.filter(event => event.startsWith("commit-click:")).length, 1);
    const { authority } = database;
    const [intent] = authority.writeIntents.listByRun(original.envelope.runId);
    assert.ok(intent?.status === "committed");
    const laterCheckpoints = authority.runCheckpoints.listByItem(descriptor.id, later.envelope.itemId);
    const publication = authority.writeIntents.getPublication(intent.writeIntentId);
    assert.ok(publication);
    const write = { intent, attempts: authority.writeAttempts.listByIntent(intent.writeIntentId), publication };
    const result = authority.runResults.get(later.envelope.runId);
    assert.ok(result);
    const settledEvidence = {
      descriptor, run: settled.run, result,
    };
    const laterReceipt = deriveRunEvidenceReceipt({ ...settledEvidence, checkpoints: laterCheckpoints, writes: [write],
      readReusedWrite: () => write,
    }).receipt;
    assert.equal(authority.evidenceReceipts.insert(laterReceipt).state, "inserted");
    const revised = compileWorkflow({ ...definition, version: 2 }).descriptor;
    assert.notEqual(revised.contractFingerprint, descriptor.contractFingerprint);
    const upgraded = createReceiptService({ database, runReader: execution.lifecycle, descriptors: [revised] });
    const reopened = upgraded.ensure(later.envelope.runId);
    const proof = receiptWriteProof(reopened.receipt);
    assert.equal(proof.completion, "save-verify");
    assert.equal(proof.proofSource, "durable-intent");
    assert.equal(reopened.state, "existing");
    assert.equal(canonicalJsonStringify(reopened.receipt), canonicalJsonStringify(laterReceipt));
    assert.equal(canonicalJsonStringify(upgraded.ensureReceipt(original.envelope.runId)), canonicalJsonStringify(originalReceipt));

    const next = start("another item");
    assert.equal((await execution.execute(next, world.SIGNAL)).outcomes.at(-1)?.state, "done");
    const initial = receipts.ensure(next.envelope.runId);
    assert.equal(initial.state, "derived");
    const initialProof = receiptWriteProof(initial.receipt);
    assert.equal(initialProof.proofSource, "durable-intent");
    assert.equal(initialProof.completion, "save-verify");

    const wrongPublication = laterCheckpoints.map(record => ({ ...record,
      output: { ...record.output, reusedWrite: { writeIntentId: intent.writeIntentId, publicationEventId: randomUUID() } },
    }));
    const [dependency] = result.dependencies;
    const [linked] = laterCheckpoints;
    const [altered] = wrongPublication;
    assert.ok(dependency?.state === "resolved" && linked && altered);
    assert.equal(dependency.outputDigest, deriveCheckpointOutputDigest(linked.output));
    assert.notEqual(dependency.outputDigest, deriveCheckpointOutputDigest(altered.output));
    assert.throws(() => deriveRunEvidenceReceipt({ ...settledEvidence, checkpoints: wrongPublication,
      readReusedWrite: () => write,
    }), ReceiptWriteCompletionAuthorityUnavailableError);

    const sourceOutcome = TransactionOutcomeSchema.parse({
      ...TransactionOutcomeSchema.parse(publication.checkpoint.output.value), proofSource: "operator-attestation",
    });
    const attestedPublication = {
      ...publication,
      ledger: LedgerEntryPayloadSchema.parse({ ...publication.ledger, proofSource: "operator-attestation" }),
      checkpoint: RunCheckpointRecordSchema.parse({ ...publication.checkpoint,
        output: { ...publication.checkpoint.output, value: sourceOutcome },
        provenance: transactionCheckpointProvenance(sourceOutcome, publication.checkpoint.writtenAt) }),
    };
    const reused = deriveRunEvidenceReceipt({ ...settledEvidence, checkpoints: laterCheckpoints, writes: [write],
      readReusedWrite: () => ({ ...write, publication: attestedPublication }),
    }).receipt;
    assert.equal(receiptWriteProof(reused).proofSource, "operator-attestation");
    assert.equal(reused.actions.find(action => action.proved !== undefined)?.writeState, "operator-confirmed");
    assert.equal(reused.result, "operator-confirmed");
    assert.deepEqual(ensureRunEvidenceReceipt({
      getRun: () => settled.run, getResult: () => result, getFailure: () => undefined,
      listCheckpointsByRun: () => laterCheckpoints, listWritesByRun: () => [write], listGateResultsByRun: () => [],
      readReusedWrite: () => ({ ...write, publication: attestedPublication }), findReceiptByRun: () => reused,
      insertReceipt: candidate => ({ state: "existing", record: RunEvidenceReceiptSchema.parse(candidate) }),
    }, revised, later.envelope.runId), { state: "existing", receipt: reused });
  } finally {
    await world.cleanup();
  }
});

it("retains the issued receipt bytes across descriptor drift and rejects an extra warning", async () => {
  const fixture = await trustWorld();
  try {
    const run = fixture.fail(fixture.create(1), 2);
    assert.ok(run.lifecycle.state === "terminal" && run.lifecycle.failureId !== undefined);
    const { runId, workflow, itemId } = run.envelope;
    const authority = fixture.database.authority;
    const result = authority.runResults.get(runId);
    const failure = authority.failures.get(run.lifecycle.failureId);
    assert.ok(result && failure);

    const checkpoints = authority.runCheckpoints.listByItem(workflow, itemId);
    const gateResults = authority.gateResults.listByRun(runId);
    const issued = deriveRunEvidenceReceipt({
      descriptor: personLookupDescriptor, run, result, failure, checkpoints, gateResults,
    }).receipt;
    const warning = issued.warnings.find(row => row.code === "INPUT_INVALID");
    assert.ok(warning);
    const stored = fixture.receipts.ensureReceipt(runId);
    const bytes = canonicalJsonStringify(stored);
    assert.equal(bytes, canonicalJsonStringify(issued));

    const store: EvidenceReceiptStore = {
      getRun: () => run,
      getResult: () => result,
      getFailure: () => failure,
      listCheckpointsByRun: () => checkpoints,
      listWritesByRun: () => [],
      listGateResultsByRun: () => gateResults,
      findReceiptByRun: () => authority.evidenceReceipts.findByRun(runId),
      insertReceipt: candidate => authority.evidenceReceipts.insert(candidate),
    };
    const wiring = createCapabilityWiringTestWorld();
    const revised = wiring.fixtureDescriptor(workflow, personLookupDescriptor.code, wiring.providersOnlyContract);
    assert.notEqual(revised.contractFingerprint, issued.descriptorFingerprint);
    const historical = ensureRunEvidenceReceipt(store, revised, runId);
    assert.equal(historical.state, "existing");
    assert.equal(canonicalJsonStringify(historical.receipt), bytes);

    const forged = RunEvidenceReceiptSchema.parse({
      ...stored,
      warnings: [...stored.warnings, {
        ...warning, id: deriveEvidenceEntryId(stored.receiptId, "warning", "unrecorded"),
        summary: "An additional input validation failed.",
      }],
    });
    assert.throws(
      () => ensureRunEvidenceReceipt({
        ...store,
        findReceiptByRun: () => forged,
        insertReceipt: () => assert.fail("a refused receipt cannot reach the immutable insert"),
      }, revised, runId),
      /receipt-warning-conflict/u,
    );
    assert.equal(canonicalJsonStringify(store.findReceiptByRun(runId)), bytes);
  } finally {
    await fixture.dispose();
  }
});

function reusedWriteReceipt() {
  const descriptor = separationsKualiFinalizationDescriptor;
  const fixture = kualiReceiptEvidence();
  const source = RunRecordSchema.parse(fixture.run);
  const write = fixture.writes[0];
  assert.ok(write?.intent.status === "committed" && source.completion?.kind === "done");
  const { intent } = write;
  const originalRows = fixture.checkpoints.map(row => RunCheckpointRecordSchema.parse(row));
  const checkpoint = originalRows.find(row => row.nodeId === "finalize-kuali");
  assert.ok(checkpoint);
  const committed = TransactionOutcomeSchema.parse(checkpoint.output.value);
  assert.equal(committed.disposition, "committed");
  const ledger = LedgerEntryPayloadSchema.parse({
    runId: intent.runId, traceId: source.envelope.traceId, attempt: intent.runAttempt,
    workflowId: intent.workflowId, itemId: intent.itemId, writeIntentId: intent.writeIntentId,
    intentGeneration: intent.generation, bindingProofDigest: intent.bindingProofDigest,
    system: intent.system, instance: "prod", idempotencyKey: intent.idempotencyKey,
    idempotencyKeyDigest: intent.idempotencyKeyDigest, proof: intent.completionProof, completionKind: "save-verify",
    proofSource: committed.proofSource, confirmedAt: intent.confirmedAt, configFingerprint: source.envelope.configFingerprint,
    dryRun: false, fencedAt: intent.fencedAt, operator: "local-operator", externalOccurredAt: { state: "absent" },
    subject: intent.bindingProof.kind === "subject-match"
      ? { state: "present", value: intent.bindingProof.expected } : { state: "absent" },
  });
  const publication = { checkpoint, ledger };
  const runId = RunIdSchema.parse("d1264233-dd33-4bc5-afaf-c2bf52ea693f");
  const observedAt = new Date(Date.parse(checkpoint.writtenAt) + 1_000).toISOString();
  const outcome = TransactionOutcomeSchema.parse({
    disposition: "already-present", proofSource: "durable-intent", proof: committed.proof,
    output: committed.output, observedAt,
  });
  const checkpoints = originalRows.map(row => RunCheckpointRecordSchema.parse(row === checkpoint
    ? { ...row, runId, output: { ...row.output, value: outcome }, writtenAt: observedAt,
      provenance: transactionCheckpointProvenance(outcome, observedAt) }
    : { ...row, runId }));
  const { completion, ...sourceFields } = source;
  const envelope = { ...source.envelope, runId, traceId: TraceIdSchema.parse("kt-170849-d126") };
  const { record: result } = buildRunResult(descriptor, {
    ...sourceFields, envelope, version: completion.expectedVersion,
    lifecycle: { state: "running", workerId: completion.claim.workerId, claimedAt: source.createdAt, heartbeatAt: observedAt },
  }, checkpoints.map(row => ({ state: "resolved", nodeId: row.nodeId, checkpoint: row })), { clock: manualClock(new Date(observedAt)) });
  const run = RunRecordSchema.parse({
    ...source, envelope, lifecycle: { state: "terminal", outcome: "done", endedAt: observedAt }, updatedAt: observedAt,
    completion: { ...completion, authorizedAt: observedAt, resultDigest: result.resultDigest },
  });
  const issued = deriveRunEvidenceReceipt({ descriptor, run, result, checkpoints, writes: [write] }).receipt;
  const store: EvidenceReceiptStore = {
    getRun: () => run,
    getResult: () => result,
    getFailure: () => undefined,
    listCheckpointsByRun: () => checkpoints,
    listWritesByRun: () => [write],
    listGateResultsByRun: () => [],
    readConfirmedWrite: id => id === intent.writeIntentId ? publication : undefined,
    findReceiptByRun: () => issued,
    insertReceipt: candidate => ({ state: "existing", record: RunEvidenceReceiptSchema.parse(candidate) }),
  };
  const wiring = createCapabilityWiringTestWorld();
  const revised = wiring.fixtureDescriptor(descriptor.id, descriptor.code, wiring.providersOnlyContract);
  assert.notEqual(revised.contractFingerprint, issued.descriptorFingerprint);
  return { store, runId, issued, revised, publication };
}

it("reopens an already-present receipt after descriptor drift using the earlier confirmation", () => {
  const { store, runId, issued, revised } = reusedWriteReceipt();
  const commit = issued.actions.find(action => action.proved !== undefined);
  assert.ok(commit?.proved);
  assert.equal(commit.proved.completion, "save-verify");
  assert.equal(commit.proved.proofSource, "durable-intent");
  const reopened = ensureRunEvidenceReceipt(store, revised, runId);
  assert.equal(reopened.state, "existing");
  assert.equal(canonicalJsonStringify(reopened.receipt), canonicalJsonStringify(issued));
});

it("refuses an already-present receipt without authenticated completion authority", () => {
  const { store, runId, revised } = reusedWriteReceipt();
  const refuseInsert = () => assert.fail("a refused receipt cannot reach the immutable insert");
  assert.throws(() => ensureRunEvidenceReceipt({
    ...store, readConfirmedWrite: () => undefined, insertReceipt: refuseInsert,
  }, revised, runId), ReceiptWriteCompletionAuthorityUnavailableError);
  assert.throws(() => ensureRunEvidenceReceipt({
    ...store, listWritesByRun: () => [], insertReceipt: refuseInsert,
  }, revised, runId), ReceiptWriteCompletionAuthorityUnavailableError);
});

it("requires retained completion authority even when the drifted descriptor keeps the transaction", () => {
  const { store, runId, issued } = reusedWriteReceipt();
  const { definition } = separations.proofs[4];
  const revised = compileWorkflow({ ...definition, input: definition.input.extend({ referenceNote: z.string().optional() }) }).descriptor;
  assert.notEqual(revised.contractFingerprint, issued.descriptorFingerprint);
  assert.deepEqual(ensureRunEvidenceReceipt(store, revised, runId), { state: "existing", receipt: issued });
  assert.throws(() => ensureRunEvidenceReceipt({
    ...store, readConfirmedWrite: () => undefined,
    insertReceipt: () => assert.fail("a refused receipt cannot reach the immutable insert"),
  }, revised, runId), ReceiptWriteCompletionAuthorityUnavailableError);
});

it("requires the earlier publication for a reused intent under the producing descriptor", () => {
  const { store, runId, issued } = reusedWriteReceipt();
  const descriptor = separationsKualiFinalizationDescriptor;
  assert.deepEqual(ensureRunEvidenceReceipt(store, descriptor, runId), { state: "existing", receipt: issued });
  assert.throws(() => ensureRunEvidenceReceipt({
    ...store, readConfirmedWrite: () => undefined,
    insertReceipt: () => assert.fail("a refused receipt cannot reach the immutable insert"),
  }, descriptor, runId), ReceiptWriteCompletionAuthorityUnavailableError);
});

it("refuses a publication from a different write generation and an altered receipt kind", () => {
  const { store, runId, revised, publication, issued } = reusedWriteReceipt();
  const refuseInsert = () => assert.fail("a refused receipt cannot reach the immutable insert");
  assert.throws(() => ensureRunEvidenceReceipt({
    ...store, insertReceipt: refuseInsert,
    readConfirmedWrite: () => ({
      ...publication,
      ledger: LedgerEntryPayloadSchema.parse({
        ...publication.ledger, intentGeneration: publication.ledger.intentGeneration + 1,
      }),
    }),
  }, revised, runId), /receipt-write-publication-conflict/u);
  const altered = RunEvidenceReceiptSchema.parse({
    ...issued, actions: issued.actions.map(action => action.proved === undefined ? action
      : { ...action, proved: { ...action.proved, completion: "receipt" } }),
  });
  assert.throws(() => ensureRunEvidenceReceipt({
    ...store, findReceiptByRun: () => altered, insertReceipt: refuseInsert,
  }, revised, runId), /receipt-write-proof-conflict/u);
});

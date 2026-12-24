import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import * as build from "../../../../src/backend/runtime/build-id.js";
import { readCancelledAnswer, nextCancelledAnswer } from "../../../../src/backend/runtime/writes/cancelled-save-read.js";
import { cancelledSaveHistory } from "../../../../src/backend/runs/trust/cancelled-save-receipt.js";
import { createTrustRunReader } from "../../../../src/backend/runs/trust/canonical-reader.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { FingerprintSchema, WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { systemIdFactory } from "../../../../src/rules/identity/identifiers.js";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { attemptingIntentFixture } from "../../../support/helpers/backend/write-sequencer-intent.js";
import { releaseSeededWriteOwners } from "../../../support/helpers/timeline-write-fixture.js";
import { fenceWriteFixture } from "../../../support/helpers/write-fence-fixture.js";
import { absentProbeEvidence, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_WORKER_ID, WRITE_FIXTURE_WORKFLOW_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { buildWriteFixtureRegistry, recordingLogger, writeFixtureSessionManager, writeFixtureSessions } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { writeFixtureDescriptor, writeFixtureQueuedRun } from "../../../support/fixtures/write-sequencer-descriptors.js";

const workers = createParkedWriteRoundTripTestWorld();
afterEach(workers.cleanup);
type Harness = Awaited<ReturnType<typeof workers.roundTrip>>;

function cancel(h: Harness, runId: string) {
  const run = h.database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "parked-write");
  const result = h.kernel.execute({ family: "run", type: "cancel", source: "dashboard", requestedBy: "local-operator",
    requestedAt: WRITE_FIXTURE_NOW, commandId: randomUUID(), target: { runId, expectedVersion: run.version } });
  assert.equal(result.state, "applied");
  const ended = h.database.authority.runs.get(runId);
  assert.ok(ended?.lifecycle.state === "terminal" && ended.lifecycle.outcome === "cancelled");
  return ended;
}

function otherPark(h: Harness, source: RunRecord) {
  const runId = randomUUID();
  const queued = RunRecordSchema.parse(writeFixtureQueuedRun({ runId }));
  const value = { eid: "10899999" };
  const run = RunRecordSchema.parse({ ...queued, input: { ...queued.input, raw: value, parsed: { ...queued.input.parsed, value } },
    envelope: { ...queued.envelope, attempt: 2, configFingerprint: source.envelope.configFingerprint, configSnapshotId: source.envelope.configSnapshotId } });
  assert.equal(h.database.authority.runs.enqueue(run).state, "inserted");
  const { intent, attempt } = attemptingIntentFixture(runId, { runAttempt: 2 });
  const key = value.eid + "|fixture-termination";
  assert.equal(fenceWriteFixture(h.database, { attempt, intent: { ...intent, itemId: run.envelope.itemId,
    idempotencyKey: key, idempotencyKeyDigest: deriveIdempotencyKeyDigest("ucpath", key) } }).state, "fenced");
  releaseSeededWriteOwners(h.database, WRITE_FIXTURE_NOW);
  return cancel(h, runId);
}

async function answer(h: Harness, run: RunRecord, readFails = false) {
  const { database, clock, scheduler, world } = h;
  const runId = run.envelope.runId;
  const [intent] = database.authority.writeIntents.listByRun(runId);
  assert.ok(intent?.status === "parked");
  const service = createReceiptService({ database, descriptors: [writeFixtureDescriptor], runReader: createTrustRunReader(database, clock) });
  const receipt = service.ensureReceipt(runId);
  const target = { runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  const request = () => workers.resolutionCommand("resolve-write-absent", target, {});
  const command = request();
  assert.equal(h.kernel.execute(command).state, "applied");
  assert.equal(h.kernel.execute(request()).state, "rejected");
  const pending = nextCancelledAnswer(database, WRITE_FIXTURE_WORKFLOW_ID, clock.now().toISOString());
  assert.ok(pending);
  const stores = buildWriteFixtureRegistry(world);
  const sessions = await writeFixtureSessionManager(writeFixtureSessions(world), stores, clock);
  const probe = absentProbeEvidence(clock.now().toISOString());
  world.probeResults.push(readFails ? new Error("Synthetic read failed") : { ...probe, evidence: { ...probe.evidence, idempotencyKeyDigest: intent.idempotencyKeyDigest } });
  const worker = { database, descriptor: writeFixtureDescriptor, workerId: WorkerIdSchema.parse(WRITE_FIXTURE_WORKER_ID), ids: systemIdFactory,
    assertCurrent: () => assert.ok(database.authority.workerSlots.get(WRITE_FIXTURE_WORKER_ID)), sessions, signal: new AbortController().signal,
    probe: { stores, sessions, clock, scheduler, taskDeadlineMs: 60_000, log: recordingLogger().log } };
  await readCancelledAnswer(worker, pending);
  await readCancelledAnswer(worker, pending);
  assert.equal(nextCancelledAnswer(database, WRITE_FIXTURE_WORKFLOW_ID, clock.now().toISOString()), undefined);
  assert.equal(database.authority.writeIntents.get(intent.writeIntentId)?.status, readFails ? "parked" : "retryable");
  assert.deepEqual(database.authority.runs.get(runId), run);
  assert.deepEqual(service.ensureReceipt(runId), receipt);
  return receipt;
}

it("refuses both answers for two cancelled saves from an earlier build and keeps both holds", async () => {
  const h = await workers.roundTrip();
  await h.park();
  const a = cancel(h, WRITE_FIXTURE_RUN_ID);
  const b = otherPark(h, a);
  const held = h.database.authority.writeIntents.listUnresolved();
  assert.equal(held.length, 2);
  const replacement = vi.spyOn(build, "currentBuildId").mockReturnValue(FingerprintSchema.parse("b".repeat(64)));
  try {
    for (const run of [a, b]) {
      const runId = run.envelope.runId;
      const intent = held.find(row => row.runId === runId);
      assert.ok(intent?.status === "parked");
      const target = { runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
      for (const type of ["resolve-write-absent", "recheck-write"] as const) {
        const result = h.kernel.execute(workers.resolutionCommand(type, target, {}));
        assert.ok(result.state === "rejected" && result.code === "policy-refused");
        assert.equal(result.message, "This save belongs to an earlier Relay build.");
      }
      assert.deepEqual(h.database.authority.runs.get(runId), run);
    }
    assert.deepEqual(h.database.authority.writeIntents.listUnresolved(), held);
    assert.equal(nextCancelledAnswer(h.database, WRITE_FIXTURE_WORKFLOW_ID, h.clock.now().toISOString()), undefined);
  } finally {
    replacement.mockRestore();
  }
});

it.each([true, false])("settles two cancelled saves independently with the first run answered first = %s", async first => {
  const h = await workers.roundTrip();
  await h.park();
  const a = cancel(h, WRITE_FIXTURE_RUN_ID);
  const b = otherPark(h, a);
  const [one, two] = first ? [a, b] : [b, a];
  h.world.events.length = 0;
  delete h.world.commitThrows;
  await answer(h, one);
  h.enqueue(randomUUID(), 3);
  const blocked = await h.resume();
  assert.equal(blocked.outcomes[0]?.state, "failed");
  assert.ok(!h.world.events.includes("prepare"));
  assert.ok(!h.world.events.includes("commit"));
  assert.equal(h.database.authority.writeIntents.listByRun(two.envelope.runId)[0]?.status, "parked");
  await answer(h, two);
  assert.deepEqual(h.database.authority.writeIntents.listUnresolved(), []);
  assert.ok(!h.world.events.includes("commit"));
});

it("keeps a failed read parked and authenticates the receipt across a later generation", async () => {
  const h = await workers.roundTrip();
  await h.park();
  const run = cancel(h, WRITE_FIXTURE_RUN_ID);
  await answer(h, run, true);
  const receipt = await answer(h, run);
  const runId = randomUUID();
  h.enqueue(runId, 2);
  h.world.probeResults.push(absentProbeEvidence(h.clock.now().toISOString()));
  assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
  assert.equal(workers.parkedIntent(h.database).generation, 2);
  const { database } = h.restart();
  const service = createReceiptService({ database, descriptors: [writeFixtureDescriptor], runReader: createTrustRunReader(database, h.clock) });
  assert.deepEqual(service.ensureReceipt(WRITE_FIXTURE_RUN_ID), receipt);
  const { authority } = database;
  const { writeAttempts, evidenceReceipts } = authority;
  assert.throws(() => cancelledSaveHistory({ ...authority, writeAttempts: {
    ...writeAttempts, listByIntent: id => writeAttempts.listByIntent(id).slice(1),
  } }, run), /cancelled-save-attempt-chain-mismatch/u);
  assert.throws(() => cancelledSaveHistory({ ...authority, evidenceReceipts: {
    ...evidenceReceipts, findByRun: () => undefined,
  } }, run), /cancelled-save-original-mismatch/u);
});

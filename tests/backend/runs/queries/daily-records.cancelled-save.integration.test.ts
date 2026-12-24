import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { WORKFLOW_RECORDS } from "../../../../src/backend/app/registries/workflow-descriptors.js";
import { createDailyRecordsReader } from "../../../../src/backend/runs/queries/daily-records.js";
import { createTrustRunReader } from "../../../../src/backend/runs/trust/canonical-reader.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import { nextCancelledAnswer, readCancelledAnswer } from "../../../../src/backend/runtime/writes/cancelled-save-read.js";
import { WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { systemIdFactory } from "../../../../src/rules/identity/identifiers.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { absentProbeEvidence, WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { buildWriteFixtureRegistry, recordingLogger, writeFixtureSessionManager, writeFixtureSessions } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { receiptWriteDescriptor as writeFixtureDescriptor, receiptWriteRun as writeFixtureQueuedRun } from "../../../support/fixtures/cancelled-save.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";

const workersWorld = createParkedWriteRoundTripTestWorld(writeFixtureQueuedRun);
const roundTrip = () => workersWorld.roundTrip(writeFixtureDescriptor, undefined, writeFixtureDescriptor);
afterEach(workersWorld.cleanup);
type Harness = Awaited<ReturnType<typeof workersWorld.roundTrip>>;

function cancel(h: Harness, runId: string) {
  const run = h.database.authority.runs.get(runId);
  assert.ok(run?.lifecycle.state === "parked-write");
  const result = h.kernel.execute({ family: "run", type: "cancel", source: "dashboard", requestedBy: "local-operator",
    requestedAt: h.clock.now().toISOString(), commandId: randomUUID(), target: { runId, expectedVersion: run.version } });
  assert.equal(result.state, "applied");
  const ended = h.database.authority.runs.get(runId);
  assert.ok(ended?.lifecycle.state === "terminal" && ended.lifecycle.outcome === "cancelled");
  return ended;
}

function recordsOutcome(h: Harness, runId: string) {
  const reader = createDailyRecordsReader({
    database: h.database, records: WORKFLOW_RECORDS, sourceIdentity: "synthetic-profile", clock: h.clock,
    personKey: "f".repeat(64), labels: {},
  });
  const rows = reader.read({ month: "2026-08", from: "2026-08-03", to: "2026-08-03" }).rows.filter(row => row.runId === runId);
  assert.equal(rows.length > 0, true);
  return rows.map(row => row.outcome);
}

function assertUnknownSave(h: Harness, runId: string) {
  const outcomes = recordsOutcome(h, runId);
  assert.equal(outcomes.includes("unknown"), true);
  assert.equal(outcomes.includes("cancelled"), false);
}

function answerAbsent(h: Harness, run: RunRecord) {
  const intent = workersWorld.parkedIntent(h.database);
  assert.ok(intent.status === "parked");
  createReceiptService({ database: h.database, descriptors: [writeFixtureDescriptor], runReader: createTrustRunReader(h.database, h.clock) }).ensureReceipt(run.envelope.runId);
  const target = { runId: run.envelope.runId, expectedVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation };
  const command = workersWorld.resolutionCommand("resolve-write-absent", target, {});
  const result = h.kernel.execute({ ...command, requestedAt: h.clock.now().toISOString() });
  assert.equal(result.state, "applied");
}

async function settleAbsent(h: Harness, database: AuthorityDatabase, run: RunRecord) {
  const pending = nextCancelledAnswer(database, writeFixtureDescriptor.id, h.clock.now().toISOString());
  assert.ok(pending);
  const stores = buildWriteFixtureRegistry(h.world);
  const sessions = await writeFixtureSessionManager(writeFixtureSessions(h.world), stores, h.clock);
  const probe = absentProbeEvidence(h.clock.now().toISOString());
  const intent = workersWorld.parkedIntent(database);
  h.world.probeResults.push({ ...probe, evidence: { ...probe.evidence, idempotencyKeyDigest: intent.idempotencyKeyDigest } });
  const slot = database.authority.workerSlots.active(writeFixtureDescriptor.id)[0];
  assert.ok(slot);
  const worker = { database, descriptor: writeFixtureDescriptor, workerId: WorkerIdSchema.parse(slot.workerId), ids: systemIdFactory,
    assertCurrent: () => assert.ok(database.authority.workerSlots.get(slot.workerId)), sessions, signal: new AbortController().signal,
    probe: { stores, sessions, clock: h.clock, scheduler: h.scheduler, taskDeadlineMs: 60_000, log: recordingLogger().log } };
  await readCancelledAnswer(worker, pending);
  assert.equal(database.authority.writeIntents.get(intent.writeIntentId)?.status, "retryable");
  assert.deepEqual(database.authority.runs.get(run.envelope.runId)?.lifecycle, run.lifecycle);
}

it("returns unknown in Records for a cancelled run until its unresolved save is answered", async () => {
  const h = await roundTrip();
  await h.park();
  assertUnknownSave(h, WRITE_FIXTURE_RUN_ID);
  const run = cancel(h, WRITE_FIXTURE_RUN_ID);
  assertUnknownSave(h, WRITE_FIXTURE_RUN_ID);
  answerAbsent(h, run);
  assertUnknownSave(h, WRITE_FIXTURE_RUN_ID);
  await settleAbsent(h, h.database, run);
  assert.equal(recordsOutcome(h, WRITE_FIXTURE_RUN_ID).includes("cancelled"), true);
});

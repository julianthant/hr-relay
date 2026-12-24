import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it } from "vitest";
import { composeNotificationReads, createProjectionDependencies, notificationDescriptors } from "../../../../src/backend/app/composition/dashboard/notification-wiring.js";
import { createTrustRunReader } from "../../../../src/backend/runs/trust/canonical-reader.js";
import { createReceiptService } from "../../../../src/backend/runs/trust/receipt-service.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createNotificationInbox } from "../../../../src/backend/runs/notifications/inbox.js";
import { notificationListProjection } from "../../../../src/backend/runs/projections/notification-list.js";
import { nextCancelledAnswer, readCancelledAnswer } from "../../../../src/backend/runtime/writes/cancelled-save-read.js";
import { WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { systemIdFactory } from "../../../../src/rules/identity/identifiers.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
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

function publishSaveNotice(h: Harness) {
  const reader = new RunRecordService({ database: h.database, clock: h.clock, ids: sequentialIdFactory("r"), publishQueued: () => undefined });
  const inbox = createNotificationInbox({ authority: h.database, clock: h.clock, ids: sequentialIdFactory("p"),
    actorId: "local-operator", runReader: reader });
  const run = h.database.authority.runs.get(WRITE_FIXTURE_RUN_ID);
  assert.ok(run?.lifecycle.state === "parked-write");
  inbox.record({ kind: "write-parked", runId: run.envelope.runId, workflowId: run.envelope.workflow, writeIntentId: run.lifecycle.writeIntentId });
  return reader;
}

function noticeStanding(h: Harness, reader: RunRecordService) {
  const deps = createProjectionDependencies({ database: h.database, lifecycle: reader, descriptors: notificationDescriptors })();
  const rows = notificationListProjection(composeNotificationReads(h.database).list("local-operator"), h.clock.now().getTime(), deps);
  const notice = rows.find(row => row.kind === "notification" && row.trigger === "write-parked");
  assert.ok(notice?.kind === "notification");
  return notice.standing === true;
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

it("keeps the save notice standing after Cancel until the unresolved intent is answered", async () => {
  const h = await roundTrip();
  await h.park();
  const reader = publishSaveNotice(h);
  assert.equal(noticeStanding(h, reader), true);
  const run = cancel(h, WRITE_FIXTURE_RUN_ID);
  assert.equal(noticeStanding(h, reader), true);
  answerAbsent(h, run);
  assert.equal(noticeStanding(h, reader), true);
  await settleAbsent(h, h.database, run);
  assert.equal(noticeStanding(h, reader), false);
});

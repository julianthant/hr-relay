import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { nextCancelledAnswer, readCancelledAnswer } from "../../../../src/backend/runtime/writes/cancelled-save-read.js";
import { WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { systemIdFactory } from "../../../../src/rules/identity/identifiers.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { answerCancelledAbsent, cancelParkedSave } from "../../../support/helpers/backend/cancelled-save-harness.js";
import { testAdmittedWorker } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { absentProbeEvidence, WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { buildWriteFixtureRegistry, recordingLogger, writeFixtureSessionManager, writeFixtureSessions } from "../../../support/fixtures/write-sequencer-fixtures.js";
import { receiptWriteDescriptor as writeFixtureDescriptor, receiptWriteRun as writeFixtureQueuedRun } from "../../../support/fixtures/cancelled-save.js";
import { answerActivityId } from "../../../../src/backend/storage/sqlite/cancelled-save.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";

const workersWorld = createParkedWriteRoundTripTestWorld(writeFixtureQueuedRun);
const roundTrip = () => workersWorld.roundTrip(writeFixtureDescriptor, undefined, writeFixtureDescriptor);
afterEach(workersWorld.cleanup);
type Harness = Awaited<ReturnType<typeof workersWorld.roundTrip>>;

function hideStart(database: AuthorityDatabase, activityId: string): AuthorityDatabase {
  const events = database.authority.timelineEvents;
  const hiddenEvents = { ...events, get: (eventId: string, runId?: string) => eventId === activityId ? undefined : events.get(eventId, runId) };
  const hiddenAuthority = { ...database.authority, timelineEvents: hiddenEvents };
  return new Proxy(database, {
    get(target, prop, receiver) {
      if (prop === "authority") return hiddenAuthority;
      const value: unknown = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      return (...args: never[]): unknown => Reflect.apply(value, target, args);
    },
  });
}

async function waitForStart(database: AuthorityDatabase, activityId: string) {
  while (database.authority.timelineEvents.get(activityId) === undefined) {
    await new Promise<void>(resolve => { setImmediate(resolve); });
  }
}

async function workerOf(h: Harness, workerId: string, database = h.database) {
  const stores = buildWriteFixtureRegistry(h.world);
  const sessions = await writeFixtureSessionManager(writeFixtureSessions(h.world), stores, h.clock);
  return { database, descriptor: writeFixtureDescriptor, workerId: WorkerIdSchema.parse(workerId), ids: systemIdFactory,
    assertCurrent: () => assert.ok(h.database.authority.workerSlots.get(workerId)), sessions, signal: new AbortController().signal,
    probe: { stores, sessions, clock: h.clock, scheduler: h.scheduler, taskDeadlineMs: 60_000, log: recordingLogger().log } };
}

it("lets the second worker leave a cancelled-save answer the first worker already opened", async () => {
  const h = await roundTrip();
  await h.park();
  const run = cancelParkedSave(h, WRITE_FIXTURE_RUN_ID);
  const clicks = h.world.events.filter(event => event.startsWith("commit-click:"));
  const { intent } = answerCancelledAbsent(h, run, workersWorld.resolutionCommand);
  const pending = nextCancelledAnswer(h.database, writeFixtureDescriptor.id, h.clock.now().toISOString());
  assert.ok(pending);
  const firstSlot = h.database.authority.workerSlots.active(writeFixtureDescriptor.id)[0];
  assert.ok(firstSlot);
  const secondSlot = testAdmittedWorker(h.database, h.clock, { path: h.profile.path, workflow: writeFixtureDescriptor.id,
    poolIndex: 2, browserSystems: ["ucpath"] });
  let release!: () => void;
  h.world.probeWait = new Promise<void>(resolve => { release = resolve; });
  const probe = absentProbeEvidence(h.clock.now().toISOString());
  h.world.probeResults.push({ ...probe, evidence: { ...probe.evidence, idempotencyKeyDigest: intent.idempotencyKeyDigest } });
  const activityId = answerActivityId(pending.command.commandId);
  const first = readCancelledAnswer(await workerOf(h, firstSlot.workerId), pending);
  await waitForStart(h.database, activityId);
  await readCancelledAnswer(await workerOf(h, secondSlot.workerId, hideStart(h.database, activityId)), pending);
  assert.equal(h.database.authority.writeIntents.get(intent.writeIntentId)?.status, "parked");
  release();
  h.world.probeWait = undefined;
  await first;
  assert.equal(nextCancelledAnswer(h.database, writeFixtureDescriptor.id, h.clock.now().toISOString()), undefined);
  assert.equal(h.database.authority.writeIntents.get(intent.writeIntentId)?.status, "retryable");
  assert.deepEqual(h.world.events.filter(event => event.startsWith("commit-click:")), clicks);
});

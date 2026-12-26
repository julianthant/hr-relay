import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { composeNotificationReads, createProjectionDependencies, notificationDescriptors } from "../../../../src/backend/app/composition/dashboard/notification-wiring.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createNotificationInbox } from "../../../../src/backend/runs/notifications/inbox.js";
import { notificationListProjection } from "../../../../src/backend/runs/projections/notification-list.js";
import { sequentialIdFactory } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { answerCancelledAbsent, cancelParkedSave, settleCancelledAbsent } from "../../../support/helpers/backend/cancelled-save-harness.js";
import { WRITE_FIXTURE_RUN_ID } from "../../../support/fixtures/write-sequencer-contracts.js";
import { receiptWriteDescriptor as writeFixtureDescriptor, receiptWriteRun as writeFixtureQueuedRun } from "../../../support/fixtures/cancelled-save.js";

const workersWorld = createParkedWriteRoundTripTestWorld(writeFixtureQueuedRun);
const roundTrip = () => workersWorld.roundTrip(writeFixtureDescriptor, undefined, writeFixtureDescriptor);
afterEach(workersWorld.cleanup);
type Harness = Awaited<ReturnType<typeof workersWorld.roundTrip>>;

function publishSaveNotice(h: Harness) {
  const reader = new RunRecordService({ database: h.database, clock: h.clock, ids: sequentialIdFactory("a"), publishQueued: () => undefined });
  const inbox = createNotificationInbox({ authority: h.database, clock: h.clock, ids: sequentialIdFactory("b"),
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

it("keeps the save notice standing after Cancel until the unresolved intent is answered", async () => {
  const h = await roundTrip();
  await h.park();
  const reader = publishSaveNotice(h);
  assert.equal(noticeStanding(h, reader), true);
  const run = cancelParkedSave(h, WRITE_FIXTURE_RUN_ID);
  assert.equal(noticeStanding(h, reader), true);
  answerCancelledAbsent(h, run, workersWorld.resolutionCommand);
  assert.equal(noticeStanding(h, reader), true);
  await settleCancelledAbsent(h, h.database, run);
  assert.equal(noticeStanding(h, reader), false);
});

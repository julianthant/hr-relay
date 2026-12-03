import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { composeQueueSummaries } from "../../../../src/backend/app/composition/dashboard/queue-summaries.js";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { DashboardDayWireSchema } from "../../../../src/models/dashboard/projection.js";
import { APP_VERSION, DAY, DESCRIPTOR_SET_HASH, instantOffsetOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { runningWorkerView } from "../../../support/helpers/backend/fake-worker-port.js";
import { createRunQueueProjectionTestWorld } from "../../../support/helpers/backend/run-queue-projection-world.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";

const { world, queuedEventOf, cleanup } = createRunQueueProjectionTestWorld();
afterEach(cleanup);

it("serves and stamps the complete mixed-day Queue wire in row order", async () => {
  const w = await world();
  const { clock, database, stateRoot } = w;
  const descriptor = { ...personLookupDescriptor, titleProjection: undefined };
  const operation = queuedEventOf(w, { seed: 1, descriptor, shape: "operation", priority: "bulk", title: "Lookup batch" });
  const member = queuedEventOf(w, { seed: 2, descriptor, shape: "operation-member", parentSeed: 1, priority: "bulk", title: "First member" });
  const overnightMember = queuedEventOf(w, { seed: 3, descriptor, shape: "operation-member", parentSeed: 1, priority: "bulk",
    title: "Overnight member", enqueuedAt: instantOffsetOf(1) });
  const selected = queuedEventOf(w, { seed: 4, descriptor, title: "Selected lookup", enqueuedAt: instantOffsetOf(0, 60_000) });
  const linked = queuedEventOf(w, { seed: 5, descriptor, parentSeed: 1, title: "Linked lookup", enqueuedAt: instantOffsetOf(1) });

  const { workflow, ts } = operation;
  assert.equal(database.authority.workerPools.plan({ workflow, expectedVersion: 0, desiredWorkers: 1,
    requestedBy: "local-operator", now: ts }).state, "applied");
  const slot = database.authority.workerSlots.allocate({ workflow, poolIndex: 1, now: ts });
  const worker = runningWorkerView(slot);

  const unexpected = (): never => assert.fail("unexpected projection fixture effect");
  const service = new RunRecordService({ database, clock, ids: { uuid: unexpected }, publishQueued: unexpected });
  const projection = createOperatorProjection({
    database, stateRoot, clock, appVersion: APP_VERSION, descriptorSetHash: DESCRIPTOR_SET_HASH,
    ledger: createTransactionHistory(database.authority),
    descriptors: { resolve: id => id === workflow ? descriptor : undefined },
    workerMembers: () => [worker],
    reader: {
      read: runId => service.read(runId),
      list: query => service.list(query),
      withRunTreeSnapshot: (ids, read) => service.withRunTreeSnapshot(ids, read),
      summaries: { ...composeQueueSummaries(database), activity: unexpected },
    },
  });
  projection.rebuildFromTimeline();
  assert.equal(projection.health().state, "live");

  const wire = DashboardDayWireSchema.parse(JSON.parse(await projection.servedDashboardDay(DAY)));
  console.info("mixed-day wire", JSON.stringify(wire));
  assert.deepEqual(wire.queueSurfaces.map(row => row.runId), [selected.runId, operation.runId, member.runId, overnightMember.runId]);
  assert.deepEqual(wire.queueSurfaces[1].linkedRuns.map(row => row.runId), [linked.runId]);
  assert.deepEqual(wire.workerCards.map(card => card.workerId), [slot.workerId]);
  assert.equal(wire.snapshotCursor, projection.cursor());
  assert.equal(wire.projectionGeneration, projection.generation());
  assert.deepEqual(DashboardDayWireSchema.parse(JSON.parse(JSON.stringify(projection.buildDashboardDayWire(DAY)))), wire);
});

import { createTrustRunReader } from "../../../../../src/backend/runs/trust/canonical-reader.js";
import { pushedRunPanel } from "../../../../../src/backend/runs/queries/run-detail-reads.js";
import { DAY, makeWorld } from "../../../../support/helpers/backend/dashboard-harness.js";
import { DashboardReadModelError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import type { ModelFrame } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createOperatorProjection } from "../../../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail, runDetailLane } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
import { createComposedDashboardReadHost } from "../../../../../src/backend/app/composition/dashboard/runtime-resources.js";
import { DESCRIPTORS, descriptorSetHash } from "../../../../../src/backend/app/registries/workflow-registry.js";
import { RunRecordService } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { bindRunDetailReadLane } from "../../../../../src/backend/runs/queries/run-detail/read-lane.js";
import { readRunPanel } from "../../../../../src/backend/runs/queries/run-detail.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import { createDashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { systemIdFactory } from "../../../../../src/rules/identity/identifiers.js";
import { failure, foundationFixture, terminalizeFixtureFailure } from "../../../../support/helpers/database-foundation/fixtures.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { AuthorityDatabase } from "../../../../support/helpers/synthetic-database-admission.js";

it("pushes a peer commit at its model sequence without a projection fold or another day or panel request", async () => {
  const f = await foundationFixture();
  const { db: database, clock, root: stateRoot } = f;
  const lanes = createComposedDashboardReadHost({ admission: f.profile.admission, database, clock, lanes: ["navigation", "model"] });
  const peer = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "stream-model-peer" }, { clock });
  try {
    const resolve = (id: string) => id === personLookupDescriptor.id ? personLookupDescriptor : undefined;
    const reader = new RunRecordService({ database, clock, ids: systemIdFactory,
      publishQueued: () => assert.fail("unexpected enqueue"), resolveDescriptor: resolve });
    const projection = createOperatorProjection({ database, reader, stateRoot, clock, appVersion: "0.1.0",
      descriptorSetHash: descriptorSetHash(DESCRIPTORS.map(descriptor => descriptor.contractFingerprint)),
      ledger: createTransactionHistory(database.authority), descriptors: { resolve }, readLanes: lanes, workerMembers: () => [] });
    projection.rebuildFromAuthority();
    const detail = createOperatorRunDetail({ database, projection, stateRoot, runReader: createTrustRunReader(database, clock), operatorName: () => "Fixture Operator" });
    bindRunDetailReadLane(detail, lanes, runDetailLane);
    const read = vi.fn((id: string, signal: AbortSignal) => readRunPanel(detail, id, signal));
    const dayRead = vi.spyOn(projection, "requestDashboardDay");
    const hub = createDashboardStreamHub({ projection,
      modelStream: { ...lanes, panel: (id, body, signal) => pushedRunPanel(detail, id, body, signal) },
      backfillGaps: { detected: () => assert.fail("unexpected gap") },
      runPanels: { read, describeRefusal: failureStatus } });
    try {
      const day = searchPartitionDay(new Date(f.run.envelope.enqueuedAt));
      const connection = await hub.connect({ day, run: f.run.envelope.runId });
      const initial = connection.initial.find(item => item.type === "snapshot") ?? await connection.next();
      assert.ok(initial?.type === "snapshot");
      assert.equal(initial.payload.queueSurfaces[0]?.status, "running");
      if (!connection.initial.some(item => item.type === "health")) assert.equal((await connection.next())?.type, "health");
      dayRead.mockClear();
      read.mockClear();
      terminalizeFixtureFailure({ ...f, db: peer }, f.run, failure());
      const position = peer.changes.capturedChangeKey().changeLogSeq;
      await vi.waitFor(() => assert.ok(connection.pending > 0));
      const update = await connection.next();
      assert.ok(update?.type === "snapshot");
      assert.equal(update.position, position);
      assert.equal(update.payload.queueSurfaces[0]?.status, "failed");
      const panel = update.rows.find(row => row.model === "run-panel");
      assert.ok(panel?.value.state === "available");
      assert.equal(panel.value.detail.header.status, "failed");
      projection.ingestAuthority();
      assert.equal(dayRead.mock.calls.length, 0);
      assert.equal(read.mock.calls.length, 0);
      assert.equal(connection.pending, 0);
    } finally { hub.close(); }
  } finally {
    peer.close();
    await lanes.close();
    await f.dispose();
  }
});

it("holds a rebuild until live, resets the generation and fails pending demand on degradation", async () => {
  const world = await makeWorld();
  const { readModel, publish } = createReadModel(() => {});
  const listeners = new Set<(frame: ModelFrame) => void>();
  const emit = (frame: ModelFrame) => {
    publish(frame);
    for (const listener of listeners) listener(frame);
  };
  const live: ModelFrame = { state: "live", seq: 0, acknowledged: 0, views: [], removed: [] };
  const hub = createDashboardStreamHub({ projection: world.projection, backfillGaps: { detected: () => assert.fail("unexpected gap") },
    modelStream: {
      model: readModel,
      onModelFrame(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  });
  try {
    const startup = await hub.connect({ day: DAY });
    assert.deepEqual(startup.initial.map(envelope => envelope.type), ["hello"]);
    const starting = startup.next();
    emit(live);
    const startupReset = await starting;
    assert.ok(startupReset?.type === "reset-required" && startupReset.reason === "generation-changed");
    startup.close();

    const connection = await hub.connect({ day: DAY });
    const day = world.projection.buildLaneDay(DAY);
    const position = day.f.position;
    const push = (seq: number) => {
      day.f.position = seq;
      emit({ ...live, seq, views: [{ key: `queue-day:${DAY}`, body: JSON.stringify(day), pinned: true }] });
    };
    push(position + 1);
    push(position + 2);
    push(position + 2);
    assert.equal(connection.pending, 2);
    const first = await connection.next();
    assert.ok(first?.type === "snapshot" && first.position === position + 1);
    const resume = { day: DAY, lastEventId: world.projection.cursor(), lastProjectionGeneration: world.projection.generation() };
    emit({ state: "rebuilding" });
    const held = connection.next();
    assert.equal(connection.pending, 1);
    const reconnect = await hub.connect(resume);
    assert.deepEqual(reconnect.initial.map(envelope => envelope.type), ["hello"]);
    const awaitingReconnect = reconnect.next();
    emit(live);
    assert.equal(connection.pending, 0);
    const reset = await held;
    assert.ok(reset?.type === "reset-required" && reset.reason === "generation-changed");
    const reconnectedReset = await awaitingReconnect;
    assert.ok(reconnectedReset?.type === "reset-required" && reconnectedReset.reason === "generation-changed");
    const next = await hub.connect({ day: DAY });
    const waiting = next.next();
    emit({ state: "degraded" });
    await assert.rejects(waiting, DashboardReadModelError);
    await assert.rejects(hub.connect(resume), DashboardReadModelError);
    assert.equal(hub.subscriberCount(), 0);
  } finally {
    hub.close();
    await world.dispose();
  }
  assert.equal(listeners.size, 0);
});

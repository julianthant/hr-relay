import { createTrustRunReader } from "../../../../../src/backend/runs/trust/canonical-reader.js";
import * as detailReads from "../../../../../src/backend/runs/queries/run-detail-reads.js";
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
import { DAY, makeWorld, runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { lane } from "../../../../support/helpers/backend/model-replica.js";
import type { ModelFrame } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import { panelOf, panelRevisions } from "./dashboard-stream.panel-reader.js";

it("acknowledges two cold stream pins at the opening position without another commit", async () => {
  const world = await makeWorld();
  const { database, projection } = world;
  const record = runRecordOf({ seed: 81 });
  const run = record.envelope.runId;
  const key = `run-panel:${run}` as const;
  const { host, frames, replica, settle } = lane(database, { queueView({ seq }) {
    const value = projection.buildLaneDay(DAY);
    value.f.position = seq;
    return { value };
  } });
  const model = host.readModel;
  const seed = new AbortController();
  let deliver: ((frame: ModelFrame) => void) | undefined;
  const panel = vi.fn(async () => panelOf(run, 2));
  const hub = createDashboardStreamHub({ projection, backfillGaps: { detected: () => assert.fail("unexpected gap") },
    modelStream: { model, panel, onModelFrame(listener) {
      deliver = listener;
      return () => { deliver = undefined; };
    } },
    runPanels: { read: async () => panelOf(run, 1), describeRefusal: failureStatus } });
  try {
    database.authority.runs.enqueue(record);
    const cached = model.open(key, seed.signal);
    settle();
    const body = await cached;
    const before = model.position().seq;
    seed.abort();
    settle();
    database.authority.runs.enqueue(runRecordOf({ seed: 82 }));
    settle();
    const position = model.position().seq;
    assert.ok(position > before);
    assert.equal(model.body(key)?.seq, before);
    const latest = frames.at(-1);
    assert.ok(latest?.state === "live");
    host.publish({ ...latest, views: [], removed: [key] });
    assert.equal(model.body(key), undefined);

    const requests = vi.spyOn(replica, "request");
    const first = await hub.connect({ day: DAY, run });
    const second = await hub.connect({ day: DAY, run });
    for (const connection of [first, second]) {
      const opening = connection.initial.find(item => item.type === "snapshot") ?? await connection.next();
      assert.ok(opening?.type === "snapshot");
      assert.deepEqual(panelRevisions(opening.rows), [1]);
      if (!connection.initial.some(item => item.type === "health")) assert.equal((await connection.next())?.type, "health");
    }
    const opens = requests.mock.calls.map(([message]) => message).filter(message => message.kind === "model-open" && message.key === key);
    assert.equal(opens.length, 2);
    const [firstOpen, secondOpen] = opens;
    assert.ok(firstOpen?.kind === "model-open" && secondOpen?.kind === "model-open");
    assert.equal(firstOpen.minimumPosition, position);
    assert.equal(secondOpen.minimumPosition, position);
    assert.ok(firstOpen.request < secondOpen.request);
    settle();
    const frame = frames.at(-1);
    assert.ok(frame?.state === "live" && deliver !== undefined);
    assert.equal(frame.seq, position);
    assert.equal(frame.acknowledged, secondOpen.request);
    assert.deepEqual(frame.views.find(view => view.key === key), { key, pinned: true, bodySeq: position, body });
    assert.equal(model.body(key, { request: secondOpen.request, position })?.seq, position);
    deliver(frame);
    for (const connection of [first, second]) {
      assert.equal(connection.pending, 1);
      const update = await connection.next();
      assert.ok(update?.type === "snapshot" && update.position === position);
      assert.deepEqual(panelRevisions(update.rows), []);
      assert.equal(connection.pending, 0);
    }
    assert.equal(panel.mock.calls.length, 0);
    first.close();
    settle();
    const held = frames.at(-1);
    assert.ok(held?.state === "live");
    assert.equal(held.views.find(view => view.key === key)?.pinned, true);
    second.close();
    settle();
    const released = frames.at(-1);
    assert.ok(released?.state === "live");
    assert.equal(released.views.find(view => view.key === key)?.pinned, false);
    assert.equal(database.changes.capturedChangeKey().changeLogSeq, position);
  } finally {
    seed.abort();
    hub.close();
    await world.dispose();
  }
});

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
      modelStream: { ...lanes, panel: (id, body, signal) => detailReads.pushedRunPanel(detail, id, body, signal) },
      backfillGaps: { detected: () => assert.fail("unexpected gap") },
      runPanels: { read, describeRefusal: failureStatus } });
    try {
      const { model } = lanes;
      assert.ok(model);
      await model.whenAt(projection.position(), AbortSignal.timeout(5_000));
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
      await vi.waitFor(() => {
        assert.ok(model.position().seq >= position);
        assert.ok(connection.pending > 0);
      });
      const update = await connection.next();
      assert.ok(update?.type === "snapshot");
      assert.equal(typeof lanes.onModelFrame, "function");
      assert.equal(typeof detailReads.pushedRunPanel, "function");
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

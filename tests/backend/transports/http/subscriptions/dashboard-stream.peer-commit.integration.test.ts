import { createTrustRunReader } from "../../../../../src/backend/runs/trust/canonical-reader.js";
import * as detailReads from "../../../../../src/backend/runs/queries/run-detail-reads.js";
import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createOperatorProjection } from "../../../../../src/backend/app/composition/dashboard/queue.js";
import { createOperatorRunDetail, runDetailLane } from "../../../../../src/backend/app/composition/dashboard/run-detail.js";
import { createComposedDashboardReadHost } from "../../../../../src/backend/app/composition/dashboard/runtime-resources.js";
import * as backendEntry from "../../../../../src/backend/app/host/backend-entry.js";
import { DESCRIPTORS, descriptorSetHash } from "../../../../../src/backend/app/registries/workflow-registry.js";
import { RunRecordService } from "../../../../../src/backend/runs/lifecycle/run-record-service.js";
import { openRunBodies } from "../../../../../src/backend/runs/queries/run-detail/model-bodies.js";
import { bindRunDetailReadLane, LanePanelSchema } from "../../../../../src/backend/runs/queries/run-detail/read-lane.js";
import { readRunPanel } from "../../../../../src/backend/runs/queries/run-detail.js";
import { createTransactionHistory } from "../../../../../src/backend/storage/sqlite/transaction-history.js";
import { createDashboardStreamHub, type DashboardStreamConnection } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { systemIdFactory } from "../../../../../src/rules/identity/identifiers.js";
import { failure, foundationFixture, terminalizeFixtureFailure } from "../../../../support/helpers/database-foundation/fixtures.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { AuthorityDatabase } from "../../../../support/helpers/synthetic-database-admission.js";
import { DAY, makeWorld, runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { lane } from "../../../../support/helpers/backend/model-replica.js";
import { testProcessImport } from "../../../../support/compiled-process.js";
import { setRunViewFacts } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";
import { RunRecordSchema } from "../../../../../src/models/run/record.js";
import type { ModelFrame, ModelRequest, ViewKey } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import { panelOf, panelRevisions, snapshotOf } from "./dashboard-stream.panel-reader.js";

async function assertOpeningPanel(connection: DashboardStreamConnection) {
  const opening = snapshotOf(connection.initial.find(item => item.type === "snapshot") ?? await connection.next());
  assert.deepEqual(panelRevisions(opening.rows), [1]);
  if (!connection.initial.some(item => item.type === "health")) assert.equal((await connection.next())?.type, "health");
}

function assertColdPinRequests(requests: readonly [ModelRequest][], key: ViewKey, position: number) {
  const messages = requests.map(([message]) => message);
  const opens = messages.filter(message => message.kind === "model-open").filter(message => message.key === key);
  assert.equal(opens.length, 4);
  const [firstRead, firstOpen, secondRead, secondOpen] = opens;
  assert.ok(firstRead && firstOpen && secondRead && secondOpen);
  assert.equal(firstRead.minimumPosition, undefined);
  assert.equal(secondRead.minimumPosition, undefined);
  assert.equal(firstOpen.minimumPosition, position);
  assert.equal(secondOpen.minimumPosition, position);
  assert.ok(firstRead.request < firstOpen.request && firstOpen.request < secondRead.request && secondRead.request < secondOpen.request);
  const releases = messages.flatMap(item => item.kind === "model-release" && item.key === key ? [item] : []);
  assert.deepEqual(releases.map(item => item.openId), [firstRead.request, secondRead.request]);
  const secondRelease = releases[1];
  assert.ok(secondRelease && secondRelease.request > secondOpen.request);
  return { secondOpen, secondRelease };
}

async function assertQueueUpdate(connection: DashboardStreamConnection, position: number) {
  assert.equal(connection.pending, 1);
  const update = snapshotOf(await connection.next());
  assert.equal(update.position, position);
  assert.deepEqual(panelRevisions(update.rows), []);
  assert.equal(connection.pending, 0);
}

it("closes the subscriber and releases the day pin when run facts throw during handoff", async () => {
  const world = await makeWorld();
  const { database, projection } = world;
  const { host, replica, settle } = lane(database);
  settle();
  const requests = vi.spyOn(replica, "request");
  const run = runRecordOf({ seed: 83 }).envelope.runId;
  const failure = new Error("run facts unavailable");
  const handoff = Promise.withResolvers<number>();
  const hub = createDashboardStreamHub({ projection, backfillGaps: { detected: () => assert.fail("unexpected gap") },
    modelStream: { model: host.readModel, onModelFrame: () => vi.fn(), runFacts() {
      queueMicrotask(() => handoff.resolve(requests.mock.calls.length));
      throw failure;
    } },
    runPanels: { read: async () => panelOf(run, 1), describeRefusal: failureStatus } });
  try {
    await assert.rejects(hub.connect({ day: DAY, run }), (error: unknown) => error === failure);
    assert.equal(await handoff.promise, 2);
    assert.equal(hub.subscriberCount(), 0);
    const [opened, released] = requests.mock.calls.map(([message]) => message);
    assert.ok(opened?.kind === "model-open" && opened.key === `queue-day:${DAY}`);
    assert.ok(released?.kind === "model-release" && released.key === opened.key && released.openId === opened.request);
    assert.equal(requests.mock.calls.length, 2);
  } finally {
    hub.close();
    await world.dispose();
  }
});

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
  const publish = host.publish;
  const panel = vi.fn(async () => panelOf(run, 2));
  const hub = createDashboardStreamHub({ projection, backfillGaps: { detected: () => assert.fail("unexpected gap") },
    modelStream: { model, panel, onModelFrame(listener) {
      const subscription = vi.spyOn(host, "publish").mockImplementation((frame: ModelFrame) => {
        publish(frame);
        listener(frame);
      });
      return () => { subscription.mockRestore(); };
    } },
    runPanels: { async read(id, signal) {
      const pending = openRunBodies(model, { kind: "panel", runId: id, captures: { state: "absent", reason: "no-captures" } },
        "{}", { signal, unwrap: body => body, panel(input) {
          assert.ok(input !== null && typeof input === "object" && "run" in input);
          const opened = RunRecordSchema.parse(input.run);
          assert.equal(opened.envelope.runId, id);
          const { detail, logs, logsPosition, sections } = panelOf(id, opened.version);
          return { detail, logs, logsPosition, sections };
        } });
      settle();
      return { state: "available", ...LanePanelSchema.parse(JSON.parse(await pending)) };
    }, describeRefusal: failureStatus } });
  try {
    database.authority.runs.enqueue(record);
    setRunViewFacts(model, "{}");
    assert.equal(record.version, 1);
    const cached = model.open(key, seed.signal);
    settle();
    const body = await cached;
    const before = model.position().seq;
    seed.abort();
    settle();
    database.authority.runs.enqueue(runRecordOf({ seed: 82 }));
    settle();
    const position = model.position().seq;
    assert.equal(model.position().state, "live");
    assert.ok(position > before);
    assert.equal(database.changes.capturedChangeKey().changeLogSeq, position);
    assert.equal(model.body(key)?.seq, before);
    const requests = vi.spyOn(replica, "request");
    const subscriptions: DashboardStreamConnection[] = [];
    for (let index = 0; index < 2; index++) {
      const latest = frames.at(-1);
      assert.ok(latest?.state === "live");
      host.publish({ ...latest, views: [], removed: [key] });
      assert.equal(model.body(key), undefined);
      const connection = await hub.connect({ day: DAY, run });
      subscriptions.push(connection);
      await assertOpeningPanel(connection);
      if (index === 0) assert.equal(model.body(key)?.seq, before);
    }
    const [first, second] = subscriptions;
    assert.ok(first !== undefined && second !== undefined);
    const { secondOpen, secondRelease } = assertColdPinRequests(requests.mock.calls, key, position);
    settle();
    const frame = frames.at(-1);
    assert.ok(frame?.state === "live");
    assert.equal(frame.seq, position);
    assert.equal(frame.acknowledged, secondRelease.request);
    assert.deepEqual(frame.views.find(view => view.key === key), { key, pinned: true, bodySeq: position, body });
    assert.equal(model.body(key, { request: secondOpen.request, position })?.seq, position);
    for (const connection of subscriptions) await assertQueueUpdate(connection, position);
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

function startPeerLanes(f: Awaited<ReturnType<typeof foundationFixture>>) {
  const argv = backendEntry.workerExecArgv().map((arg, index, args) => args[index - 1] === "--import" ? testProcessImport() : arg);
  const loader = vi.spyOn(backendEntry, "workerExecArgv").mockReturnValue(argv);
  try {
    return createComposedDashboardReadHost({ admission: f.profile.admission, database: f.db, clock: f.clock,
      lanes: ["navigation", "model"], start: "parallel" });
  } finally {
    loader.mockRestore();
  }
}

it("pushes a peer commit at its model sequence without a projection fold or another day or panel request", async () => {
  const f = await foundationFixture();
  const { db: database, clock, root: stateRoot } = f;
  const lanes = startPeerLanes(f);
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
    const { model } = lanes;
    assert.ok(model);
    const issued = new Map<string, number>();
    const hub = createDashboardStreamHub({ projection,
      modelStream: { ...lanes, model: { ...model, open(key, signal, queue, options) {
        return model.open(key, signal, queue, { ...options, onIssued(request) {
          issued.set(key, request);
          options?.onIssued?.(request);
        } });
      } }, panel: (id, body, signal) => detailReads.pushedRunPanel(detail, id, body, signal) },
      backfillGaps: { detected: () => assert.fail("unexpected gap") },
      runPanels: { read, describeRefusal: failureStatus } });
    let stop: (() => void) | undefined;
    try {
      await Promise.all([lanes.ready, model.whenAt(projection.position(), AbortSignal.timeout(5_000))]);
      const day = searchPartitionDay(new Date(f.run.envelope.enqueuedAt));
      const pins = new Set<string>([`queue-day:${day}`, `run-panel:${f.run.envelope.runId}`]);
      const expected = [...pins];
      const ready = Promise.withResolvers<void>();
      assert.ok(lanes.onModelFrame);
      stop = lanes.onModelFrame(frame => {
        if (frame.state !== "live") return;
        for (const view of frame.views) {
          const request = issued.get(view.key);
          if (view.pinned && request !== undefined && frame.acknowledged >= request) pins.delete(view.key);
        }
        if (pins.size === 0) ready.resolve();
      });
      const connection = await hub.connect({ day, run: f.run.envelope.runId });
      assert.deepEqual([...issued.keys()], expected);
      const initial = connection.initial.find(item => item.type === "snapshot") ?? await connection.next();
      assert.ok(initial?.type === "snapshot");
      assert.equal(initial.payload.queueSurfaces[0]?.status, "running");
      if (!connection.initial.some(item => item.type === "health")) assert.equal((await connection.next())?.type, "health");
      await ready.promise;
      stop();
      stop = undefined;
      assert.equal(connection.pending, 0);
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
    } finally {
      stop?.();
      hub.close();
    }
  } finally {
    peer.close();
    await lanes.close();
    await f.dispose();
  }
});

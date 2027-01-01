import { createTrustRunReader } from "../../../../../src/backend/runs/trust/canonical-reader.js";
import { pushedRunPanel } from "../../../../../src/backend/runs/queries/run-detail-reads.js";
import { claimRunOf, DAY, makeWorld, queuedEventOf, traceOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { TargetNotFoundError } from "../../../../../src/backend/runs/commands/refusals.js";
import { createNoteTimelineWriter } from "../../../../../src/backend/storage/events/note-timeline-writer.js";
import type { TimelineEventRecord } from "../../../../../src/models/events/timeline.js";
import { RunIdSchema, type RunId } from "../../../../../src/rules/identity/ids.js";
import { changeOf, manualTimers, panelOf, panelRevisions, syntheticModel } from "./dashboard-stream.panel-reader.js";
import { DashboardReadModelError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";
import type { ModelRequest } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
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
import { WorkerCardWireSchema } from "../../../../../src/models/dashboard/worker-card.js";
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
  const { emit, live, stream, listeners } = syntheticModel(world.projection.position());
  const hub = createDashboardStreamHub({ projection: world.projection, backfillGaps: { detected: () => assert.fail("unexpected gap") }, modelStream: stream });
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



it("refreshes worker facts at the same committed sequence on a resumed day without another lane read", async () => {
  const world = await makeWorld();
  const { emit, live, stream } = syntheticModel(world.projection.position());
  emit(live);
  let revision = 1;
  const reads = vi.spyOn(world.projection, "requestDashboardDay");
  const hub = createDashboardStreamHub({ projection: world.projection, backfillGaps: { detected: () => assert.fail("unexpected gap") },
    modelStream: { ...stream, queueFacts: () => ({ revision, facts: {} }) } });
  try {
    const first = await hub.connect({ day: DAY });
    const before = first.initial.find(message => message.type === "snapshot");
    assert.ok(before?.type === "snapshot");
    assert.deepEqual(before.payload.workerCards, []);
    first.close();
    reads.mockClear();
    revision += 1;
    const { day, workerId } = changedWorkerDay(world, revision);
    const frame = { ...live, seq: before.position, views: [{ key: `queue-day:${DAY}` as const, body: JSON.stringify(day), pinned: true, processRevision: revision }] };
    emit(frame);
    const resumed = await hub.connect({ day: DAY, lastEventId: before.cursor, lastProjectionGeneration: before.payload.projectionGeneration });
    assert.ok(resumed.initial.some(message => message.type === "change"));
    assert.ok(resumed.initial.every(message => message.type !== "snapshot"));
    const stale = world.projection.buildLaneDay(DAY);
    emit({ ...frame, views: [{ ...frame.views[0], body: JSON.stringify(stale), processRevision: revision - 1 }] });
    assert.equal(resumed.pending, 0);
    emit(frame);
    assert.equal(resumed.pending, 1);
    const latest = await resumed.next();
    assert.ok(latest?.type === "snapshot" && latest.position === before.position);
    assert.equal(latest.payload.workerCards[0]?.workerId, workerId);
    assert.equal(latest.payload.workerCards[0]?.directive, "pause");
    emit(frame);
    assert.equal(resumed.pending, 0);
    assert.equal(reads.mock.calls.length, 0);
  } finally {
    hub.close();
    await world.dispose();
  }
});

function changedWorkerDay(world: Awaited<ReturnType<typeof makeWorld>>, revision: number) {
  const day = world.projection.buildLaneDay(DAY);
  const { id: workflowId } = personLookupDescriptor;
  const workerId = workflowId + "-worker-1";
  day.d.workerCards = [WorkerCardWireSchema.parse({
    workerId, workflowId, member: { workerId, workflowId, ordinal: 1, poolIndex: 1 }, state: "idle", directive: "pause",
    startedAt: world.clock.now().toISOString(), currentRun: { state: "absent", reason: "idle" }, browsers: [], revision,
  })];
  return { day, workerId };
}

it.each(["when framed", "while the day read is held", "unchanged"] as const)(
  "compares the first model body with the exact opening worker revision (%s)", async change => {
    const world = await makeWorld();
    const { projection } = world;
    const { emit, live, stream } = syntheticModel(projection.position());
    emit(live);
    let revision = 1;
    const opening = { ...await projection.requestDashboardDay(DAY), processRevision: revision };
    const waiting = Promise.withResolvers<typeof opening>();
    const reads = vi.spyOn(projection, "requestDashboardDay").mockReturnValue(
      change === "while the day read is held" ? waiting.promise : opening,
    );
    const publish = (body: ReturnType<typeof projection.buildLaneDay>) => emit({
      ...live, seq: opening.facts.position,
      views: [{ key: `queue-day:${DAY}`, pinned: true, processRevision: revision, body: JSON.stringify(body) }],
    });
    const changed = () => {
      revision += 1;
      publish(changedWorkerDay(world, revision).day);
    };
    if (change === "when framed") {
      const stamp = projection.stampDay.bind(projection);
      vi.spyOn(projection, "stampDay").mockImplementationOnce((...args) => {
        const body = stamp(...args);
        changed();
        return body;
      });
    }
    const hub = createDashboardStreamHub({ projection, backfillGaps: { detected: () => assert.fail("unexpected gap") },
      modelStream: { ...stream, queueFacts: () => ({ revision, facts: {} }) } });
    try {
      const openingConnection = hub.connect({ day: DAY });
      if (change === "while the day read is held") {
        assert.equal(reads.mock.calls.length, 1);
        changed();
        waiting.resolve(opening);
      }
      const connection = await openingConnection;
      const before = connection.initial.find(message => message.type === "snapshot");
      assert.ok(before?.type === "snapshot");
      assert.deepEqual(before.payload.workerCards, []);
      if (change === "unchanged") {
        publish(projection.buildLaneDay(DAY));
        assert.equal(connection.pending, 0);
      } else {
        const { day, workerId } = changedWorkerDay(world, revision);
        publish(day);
        assert.equal(connection.pending, 1);
        const latest = await connection.next();
        assert.ok(latest?.type === "snapshot" && latest.position === before.position);
        assert.equal(latest.payload.workerCards[0]?.workerId, workerId);
        publish(day);
        assert.equal(connection.pending, 0);
      }
      assert.equal(reads.mock.calls.length, 1);
    } finally {
      hub.close();
      await world.dispose();
    }
  },
);

it("holds every pinned Queue to the newest worker facts observed while a reply is in flight", async () => {
  const world = await makeWorld();
  const { projection } = world;
  const requests: number[] = [];
  const { emit, live, stream } = syntheticModel(projection.position(), request => {
    if (request.kind === "model-open" && request.queue !== undefined) requests.push(request.queue.revision);
  });
  emit(live);
  let revision = 1;
  const opening = { ...await projection.requestDashboardDay(DAY), processRevision: revision };
  const reads = vi.spyOn(projection, "requestDashboardDay").mockReturnValue(opening);
  const changes = vi.spyOn(projection, "onChange");
  const hub = createDashboardStreamHub({ projection, backfillGaps: { detected: () => assert.fail("unexpected gap") },
    modelStream: { ...stream, queueFacts: () => ({ revision, facts: {} }) } });
  try {
    const fresh = await hub.connect({ day: DAY });
    const snapshot = fresh.initial.find(message => message.type === "snapshot");
    assert.ok(snapshot?.type === "snapshot");
    const resumed = await hub.connect({ day: DAY, lastEventId: snapshot.cursor, lastProjectionGeneration: snapshot.payload.projectionGeneration });
    assert.ok(resumed.initial.some(message => message.type === "change"));
    const observe = changes.mock.calls[0]?.[0];
    assert.ok(observe);
    const moveWorker = () => {
      revision += 1;
      observe({ kind: "snapshot", cursor: projection.takeCursor(), position: snapshot.position });
    };
    assert.deepEqual(requests.splice(0), [1, 1]);
    moveWorker();
    moveWorker();
    assert.deepEqual(requests, [2, 3]);
    const publish = (processRevision: number) => emit({ ...live, seq: snapshot.position, views: [{
      key: `queue-day:${DAY}`, pinned: true, processRevision, body: JSON.stringify(changedWorkerDay(world, processRevision).day),
    }] });
    publish(2);
    assert.equal(fresh.pending, 0);
    assert.equal(resumed.pending, 0);
    publish(3);
    for (const connection of [fresh, resumed]) {
      assert.equal(connection.pending, 1);
      const update = await connection.next();
      assert.ok(update?.type === "snapshot" && update.position === snapshot.position);
      assert.equal(update.payload.workerCards[0]?.revision, 3);
    }
    publish(3);
    assert.equal(fresh.pending, 0);
    assert.equal(resumed.pending, 0);
    assert.equal(reads.mock.calls.length, 1);
  } finally {
    hub.close();
    await world.dispose();
  }
});

it("delivers healthy topics in the same frame that refuses another pinned day", async () => {
  const world = await makeWorld();
  const requests: ModelRequest[] = [];
  const { emit, live, stream } = syntheticModel(world.projection.position(), request => requests.push(request));
  emit(live);
  const hub = createDashboardStreamHub({ projection: world.projection, backfillGaps: { detected: () => assert.fail("unexpected gap") }, modelStream: stream });
  try {
    const bad = await hub.connect({ day: DAY });
    const healthyDay = "2026-08-02";
    const good = await hub.connect({ day: healthyDay });
    const refused = assert.rejects(bad.next(), DashboardReadModelError);
    const healthy = world.projection.buildLaneDay(healthyDay);
    const position = ++healthy.f.position;
    const latest = requests.findLast(request => request.kind === "model-open");
    assert.ok(latest?.kind === "model-open");
    emit({ ...live, seq: position, acknowledged: latest.request, views: [{ key: `queue-day:${healthyDay}`, pinned: true, body: JSON.stringify(healthy) }],
      failed: [{ state: "refused", key: `queue-day:${DAY}`, code: "DASHBOARD_READ_MODEL_UNAVAILABLE", cause: { detail: "fixture view budget" } }] });
    await refused;
    assert.equal(hub.subscriberCount(), 1);
    const update = await good.next();
    assert.ok(update?.type === "snapshot" && update.position === position);
    assert.equal(update.payload.day, healthyDay);
  } finally {
    hub.close();
    await world.dispose();
  }
});

it("leaves a newer pin alive when a delayed refusal acknowledges only the older subscription", async () => {
  const world = await makeWorld();
  const requests: ModelRequest[] = [];
  const { emit, live, stream } = syntheticModel(world.projection.position(), request => requests.push(request));
  emit(live);
  const hub = createDashboardStreamHub({ projection: world.projection, modelStream: stream,
    backfillGaps: { detected: () => assert.fail("unexpected gap") } });
  try {
    const first = await hub.connect({ day: DAY });
    const second = await hub.connect({ day: DAY });
    const [prior, current] = requests.filter(request => request.kind === "model-open");
    assert.ok(prior?.kind === "model-open" && current?.kind === "model-open" && prior.request < current.request);
    const failed = assert.rejects(first.next(), DashboardReadModelError);
    emit({ ...live, acknowledged: prior.request,
      failed: [{ state: "refused", key: `queue-day:${DAY}`, code: "DASHBOARD_READ_MODEL_UNAVAILABLE", cause: { detail: "fixture view budget" } }] });
    await failed;
    assert.equal(hub.subscriberCount(), 1);
    const day = world.projection.buildLaneDay(DAY);
    const seq = ++day.f.position;
    const views = [{ key: `queue-day:${DAY}` as const, pinned: true, body: JSON.stringify(day) }];
    emit({ ...live, seq, acknowledged: prior.request, views });
    assert.equal(second.pending, 0);
    emit({ ...live, seq, acknowledged: current.request, views });
    const update = await second.next();
    assert.ok(update?.type === "snapshot" && update.position === seq);
  } finally {
    hub.close();
    await world.dispose();
  }
});

it("refreshes the open run panel's worker facts at the same authority sequence", async () => {
  const world = await makeWorld();
  const run = RunIdSchema.parse(uuidOf(1));
  const { projection } = world;
  const requests: ModelRequest[] = [];
  const { emit, live, stream } = syntheticModel(projection.position(), request => requests.push(request));
  emit(live);
  let revision = 1;
  const changes = vi.spyOn(projection, "onChange");
  const read = vi.fn(async () => panelOf(run, 1));
  const panel = vi.fn(async (id: RunId, body: string) => panelOf(id, body === "updated-worker-lifetime" ? 2 : 99));
  const runFacts = () => JSON.stringify({ operatorName: "Fixture Operator", workers: [{ lifetimeId: "owner-" + revision, version: revision }] });
  const modelStream = { ...stream, panel, queueFacts: () => ({ revision, facts: {} }), runFacts };
  const hub = createDashboardStreamHub({ projection, modelStream, backfillGaps: { detected: () => assert.fail("unexpected gap") },
    runPanels: { read, describeRefusal: failureStatus } });
  try {
    const connection = await hub.connect({ day: DAY, run });
    const snapshot = connection.initial.find(message => message.type === "snapshot") ?? await connection.next();
    assert.ok(snapshot?.type === "snapshot");
    assert.deepEqual(panelRevisions(snapshot.rows), [1]);
    if (!connection.initial.some(message => message.type === "health")) assert.equal((await connection.next())?.type, "health");
    const initialPanel = requests.find(request => request.kind === "model-open" && request.key === `run-panel:${run}`);
    assert.ok(initialPanel?.kind === "model-open" && initialPanel.facts === runFacts());
    read.mockClear();
    const observe = changes.mock.calls[0]?.[0];
    assert.ok(observe);
    revision += 1;
    observe({ kind: "snapshot", cursor: projection.takeCursor(), position: snapshot.position });
    const panelOpens = requests.filter(request => request.kind === "model-open" && request.key === `run-panel:${run}`);
    assert.equal(panelOpens.length, 2);
    const panelOpen = panelOpens.at(-1);
    assert.ok(panelOpen?.kind === "model-open" && panelOpen.request > initialPanel.request && panelOpen.facts === runFacts());
    emit({ ...live, seq: snapshot.position, acknowledged: initialPanel.request, views: [{
      key: `run-panel:${run}`, body: "obsolete-worker-lifetime", pinned: true,
    }] });
    assert.equal(connection.pending, 0);
    assert.equal(panel.mock.calls.length, 0);
    emit({ ...live, seq: snapshot.position, acknowledged: panelOpen.request, views: [{
      key: `run-panel:${run}`, body: "updated-worker-lifetime", pinned: true,
    }] });
    const updated = changeOf(await connection.next());
    assert.equal(updated.position, snapshot.position);
    assert.deepEqual(panelRevisions(updated.rows), [2]);
    assert.equal(read.mock.calls.length, 0);
  } finally {
    hub.close();
    await world.dispose();
  }
});

async function verifyPanelOpening(refresh: boolean, cachedBehindQueue = false) {
  const world = await makeWorld();
  if (cachedBehindQueue) queuedEventOf(world, { seed: 1 });
  const run = RunIdSchema.parse(uuidOf(1));
  const { projection } = world;
  const requests: ModelRequest[] = [];
  const { emit, live, stream } = syntheticModel(projection.position(), request => requests.push(request));
  emit(live);
  let revision = 1;
  const read = vi.fn(async () => {
    const opening = panelOf(run, revision);
    assert.equal(requests.some(request => request.kind === "model-open" && request.key === `run-panel:${run}`), false);
    if (refresh) revision += 1;
    return opening;
  });
  const panel = vi.fn(async (id: RunId, body: string) => panelOf(id, Number(body)));
  const modelStream = { ...stream, panel, queueFacts: () => ({ revision, facts: {} }), runFacts: () => String(revision) };
  const hub = createDashboardStreamHub({ projection, modelStream, backfillGaps: { detected: () => assert.fail("unexpected gap") },
    runPanels: { read, describeRefusal: failureStatus } });
  try {
    const connection = await hub.connect({ day: DAY, run });
    const snapshot = connection.initial.find(message => message.type === "snapshot") ?? await connection.next();
    assert.ok(snapshot?.type === "snapshot");
    assert.deepEqual(panelRevisions(snapshot.rows), [1]);
    if (!connection.initial.some(message => message.type === "health")) assert.equal((await connection.next())?.type, "health");
    const opened = requests.find(request => request.kind === "model-open" && request.key === `run-panel:${run}`);
    assert.ok(opened?.kind === "model-open" && opened.facts === String(revision));
    const view = { key: `run-panel:${run}` as const, body: String(revision), pinned: true };
    const frame = { ...live, seq: snapshot.position, acknowledged: opened.request, views: [view] };
    if (cachedBehindQueue) {
      assert.ok(snapshot.position > 0);
      emit({ ...frame, views: [{ ...view, bodySeq: snapshot.position - 1 }] });
      assert.equal(connection.pending, 0);
      assert.equal(panel.mock.calls.length, 0);
      frame.views = [{ ...view, body: "2" }];
    }
    emit(frame);
    if (refresh || cachedBehindQueue) {
      assert.equal(connection.pending, 1);
      const updated = changeOf(await connection.next());
      assert.equal(updated.position, snapshot.position);
      assert.deepEqual(panelRevisions(updated.rows), [2]);
    }
    emit(frame);
    assert.equal(connection.pending, 0);
    assert.equal(read.mock.calls.length, 1);
    const expectedReads = Number(refresh || cachedBehindQueue);
    assert.equal(panel.mock.calls.length, expectedReads);
    for (let offset = 1; offset <= 3; offset++) emit({ ...frame, seq: frame.seq + offset });
    assert.equal(connection.pending, 0);
    assert.equal(panel.mock.calls.length, expectedReads);
    emit({ ...frame, seq: frame.seq + 3, views: [{ ...view, body: "99", bodySeq: frame.seq + 2 }] });
    assert.equal(connection.pending, 0);
  } finally {
    hub.close();
    await world.dispose();
  }
}

it.each([true, false])("reconciles the first same-sequence panel when worker facts change before pinning (%s)", refresh =>
  verifyPanelOpening(refresh));

it("keeps an older acknowledged panel as the baseline for a subsequent panel at the Queue sequence", () =>
  verifyPanelOpening(false, true));

it.each([false, true])("won't release an overflow reset during rebuild (overflow already pending %s)", async pendingBeforeRebuild => {
  const world = await makeWorld();
  const { emit, live, stream } = syntheticModel(world.projection.position());
  emit(live);
  let notify: () => void = () => assert.fail("missing notification subscription");
  const overflow = () => { for (let index = 0; index < 3; index += 1) notify(); };
  const hub = createDashboardStreamHub({ projection: world.projection, maxPending: 2,
    backfillGaps: { detected: () => assert.fail("unexpected gap") }, modelStream: stream,
    notificationList: { read: () => [], onChange(listener) {
      notify = listener;
      return () => {};
    } } });
  try {
    const connection = await hub.connect({ day: DAY });
    if (pendingBeforeRebuild) overflow();
    emit({ state: "rebuilding" });
    const delivered: unknown[] = [];
    const waiting = connection.next();
    void waiting.then(message => delivered.push(message));
    if (!pendingBeforeRebuild) overflow();
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(delivered, []);
    assert.ok(connection.pending <= 2);
    emit(live);
    const reset = await waiting;
    assert.ok(reset?.type === "reset-required" && reset.reason === "generation-changed");
  } finally {
    hub.close();
    await world.dispose();
  }
});


it("recovers a pushed panel and a missing note target through the pinned model without a panel lane read", async () => {
  const world = await makeWorld();
  queuedEventOf(world, { seed: 1 });
  claimRunOf(world, 1);
  const run = RunIdSchema.parse(uuidOf(1));
  const requests: ModelRequest[] = [];
  const { emit, live, stream } = syntheticModel(world.projection.position(), request => requests.push(request));
  const changes = vi.spyOn(world.projection, "onChange");
  let revision = 1;
  const timers = manualTimers();
  emit(live);
  let committedNotes: ((records: readonly TimelineEventRecord[]) => void) | undefined;
  const read = vi.fn(async () => panelOf(run, 1));
  const panel = vi.fn(async (id: RunId, body: string) => panelOf(id, body === "pinned-panel" ? 2 : 99))
    .mockRejectedValueOnce(new DashboardReadModelError());
  const hub = createDashboardStreamHub({ projection: world.projection, schedule: timers.schedule,
    backfillGaps: { detected: () => assert.fail("unexpected gap") }, modelStream: { ...stream, panel, queueFacts: () => ({ revision, facts: {} }), runFacts: () => String(revision) },
    runPanels: { read, describeRefusal: failureStatus, committedNotes: {
      subscribe(listener) {
        committedNotes = listener;
        return () => { committedNotes = undefined; };
      },
      project() { throw new TargetNotFoundError("fixture note target missing"); },
    } } });
  try {
    const connection = await hub.connect({ day: DAY, run });
    const snapshot = connection.initial.find(message => message.type === "snapshot") ?? await connection.next();
    assert.ok(snapshot?.type === "snapshot");
    assert.deepEqual(panelRevisions(snapshot.rows), [1]);
    if (!connection.initial.some(message => message.type === "health")) assert.equal((await connection.next())?.type, "health");
    read.mockClear();
    const original = requests.find(request => request.kind === "model-open" && request.key === `run-panel:${run}`);
    assert.ok(original?.kind === "model-open");
    const frame = { ...live, seq: live.seq + 1, acknowledged: original.request, views: [{ key: `run-panel:${run}` as const, body: "pinned-panel", pinned: true }] };
    emit(frame);
    const refused = changeOf(await connection.next());
    assert.deepEqual(panelRevisions(refused.rows), ["DASHBOARD_READ_MODEL_UNAVAILABLE"]);
    assert.deepEqual(timers.timers.filter(timer => !timer.cancelled).map(timer => timer.delayMs), [5_000]);
    timers.fireOldest();
    assert.deepEqual(panelRevisions(changeOf(await connection.next()).rows), [2]);

    const noteWriter = createNoteTimelineWriter({ repository: world.timeline, clock: world.clock });
    noteWriter.emitNote({ workflow: "person-lookup", level: "step", message: "Fixture note",
      address: { runId: run, traceId: traceOf(1), attempt: 1, spanPath: traceOf(1) } });
    const note = world.timeline.page({ runId: run }).findLast(entry => entry.payload.kind === "note");
    assert.ok(note !== undefined && committedNotes !== undefined);
    const observe = changes.mock.calls[0]?.[0];
    assert.ok(observe);
    revision++;
    observe({ kind: "snapshot", cursor: world.projection.takeCursor(), position: frame.seq });
    const older = { ...frame, views: [{ ...frame.views[0], body: "obsolete-worker-lifetime" }] };
    emit(older);
    committedNotes([note]);
    await Promise.resolve();
    await Promise.resolve();
    const recovery = requests.filter(item => item.kind === "model-open" && item.key === `run-panel:${run}`).at(-1);
    assert.ok(recovery?.kind === "model-open");
    assert.equal(requests.filter(item => item.kind === "model-open" && item.key === `run-panel:${run}`).length, 3);
    emit({ ...frame, acknowledged: recovery.request, views: [] });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(panel.mock.calls.length, 2);
    emit({ ...frame, acknowledged: recovery.request });
    assert.deepEqual(panelRevisions(changeOf(await connection.next()).rows), [2]);
    assert.equal(panel.mock.calls.length, 3);
    assert.equal(read.mock.calls.length, 0);
  } finally {
    hub.close();
    await world.dispose();
  }
});

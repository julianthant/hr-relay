import { claimRunOf, DAY, makeWorld, queuedEventOf, traceOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { TargetNotFoundError } from "../../../../../src/backend/runs/commands/refusals.js";
import { createNoteTimelineWriter } from "../../../../../src/backend/storage/events/note-timeline-writer.js";
import type { TimelineEventRecord } from "../../../../../src/models/events/timeline.js";
import { RunIdSchema, type RunId } from "../../../../../src/rules/identity/ids.js";
import { changeOf, manualTimers, panelOf, panelRevisions } from "./dashboard-stream.panel-reader.js";
import { DashboardReadModelError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";
import type { ModelFrame, ModelRequest } from "../../../../../src/backend/storage/sqlite/read-model/model-protocol.js";
import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createDashboardStreamHub, type DashboardStreamConnection } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { failureStatus } from "../../../../../src/backend/transports/http/routes/failure-status.js";
import { WorkerCardWireSchema } from "../../../../../src/models/dashboard/worker-card.js";
import { workerPoolMember, WorkerSlotRecordSchema } from "../../../../../src/models/run/worker-slot.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { createReadModel } from "../../../../../src/backend/storage/sqlite/read-model/read-model.js";

function syntheticModel(seq: number, send: Parameters<typeof createReadModel>[0] = () => {}) {
  const requests: ModelRequest[] = [];
  let issued = 0;
  const { readModel, publish } = createReadModel(request => {
    if ("request" in request) issued = request.request;
    requests.push(request);
    send(request);
  });
  const listeners = new Set<(frame: ModelFrame) => void>();
  const emit = (frame: ModelFrame) => {
    const reply = frame.state === "live" && frame.acknowledged === 0 ? { ...frame, acknowledged: issued } : frame;
    publish(reply);
    for (const listener of listeners) listener(reply);
  };
  const live: Extract<ModelFrame, { state: "live" }> = { state: "live", seq, acknowledged: 0, views: [], removed: [] };
  const stream = {
    model: readModel,
    onModelFrame(listener: (frame: ModelFrame) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return { emit, live, stream, listeners, requests };
}

it("holds a rebuild until live, resets the generation and fails pending demand on degradation", async () => {
  const world = await makeWorld();
  const { emit, live, stream, listeners } = syntheticModel(world.projection.position());
  const hub = createDashboardStreamHub({ projection: world.projection, backfillGaps: { detected: () => assert.fail("unexpected gap") }, modelStream: stream });
  try {
    assert.equal(listeners.size, 1);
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
  const { emit, live, stream, listeners } = syntheticModel(world.projection.position());
  emit(live);
  let revision = 1;
  const reads = vi.spyOn(world.projection, "requestDashboardDay");
  const hub = createDashboardStreamHub({ projection: world.projection, backfillGaps: { detected: () => assert.fail("unexpected gap") },
    modelStream: { ...stream, queueFacts: () => ({ revision, facts: {} }) } });
  try {
    assert.equal(listeners.size, 1);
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
  const workflowId = personLookupDescriptor.id, workerId = workflowId + "-worker-1", startedAt = world.clock.now().toISOString();
  const slot = WorkerSlotRecordSchema.parse({ workerId, workflow: workflowId, ordinal: 1, poolIndex: 1,
    paused: true, retiredAt: null, createdAt: startedAt, updatedAt: startedAt });
  day.d.workerAuthority = { state: "present", members: [slot] };
  day.d.workerCards = [WorkerCardWireSchema.parse({
    workerId, workflowId, member: workerPoolMember(slot), state: "idle", directive: "pause",
    startedAt, currentRun: { state: "absent", reason: "idle" }, browsers: [], revision,
  })];
  return { day, workerId };
}

it.each(["when framed", "while the day read is held", "unchanged"] as const)(
  "compares the first model body with the exact opening worker revision (%s)", async change => {
    const world = await makeWorld();
    const { projection } = world;
    const { emit, live, stream, listeners } = syntheticModel(projection.position());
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
    let openingSettled: Promise<unknown> | undefined;
    try {
      assert.equal(listeners.size, 1);
      const openingConnection = hub.connect({ day: DAY });
      openingSettled = Promise.allSettled([openingConnection]);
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
      waiting.resolve(opening);
      hub.close();
      await openingSettled;
      await world.dispose();
    }
  },
);

it("holds every pinned Queue to the newest worker facts observed while a reply is in flight", async () => {
  const world = await makeWorld();
  const { projection } = world;
  const requests: number[] = [];
  const { emit, live, stream, listeners } = syntheticModel(projection.position(), request => {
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
    assert.equal(listeners.size, 1);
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
  const { emit, live, stream, listeners, requests } = syntheticModel(world.projection.position());
  emit(live);
  const hub = createDashboardStreamHub({ projection: world.projection, backfillGaps: { detected: () => assert.fail("unexpected gap") }, modelStream: stream });
  try {
    assert.equal(listeners.size, 1);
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
  const { emit, live, stream, listeners, requests } = syntheticModel(world.projection.position());
  emit(live);
  const hub = createDashboardStreamHub({ projection: world.projection, modelStream: stream,
    backfillGaps: { detected: () => assert.fail("unexpected gap") } });
  try {
    assert.equal(listeners.size, 1);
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

async function openingSnapshot(connection: DashboardStreamConnection, recovery = false) {
  const snapshot = connection.initial.find(message => message.type === "snapshot") ?? await connection.next();
  assert.ok(snapshot?.type === "snapshot");
  assert.deepEqual(panelRevisions(snapshot.rows), [recovery ? "DASHBOARD_READ_MODEL_UNAVAILABLE" : 1]);
  if (!connection.initial.some(message => message.type === "health")) assert.equal((await connection.next())?.type, "health");
  return snapshot;
}

it("refreshes the open run panel's worker facts at the same authority sequence", async () => {
  const world = await makeWorld();
  const run = RunIdSchema.parse(uuidOf(1));
  const { projection } = world;
  const { emit, live, stream, listeners, requests } = syntheticModel(projection.position());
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
    assert.equal(listeners.size, 1);
    const connection = await hub.connect({ day: DAY, run });
    const snapshot = await openingSnapshot(connection);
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

    const next = await hub.connect({ day: DAY, run });
    await openingSnapshot(next);
    const [queue, details] = requests.filter(item => item.kind === "model-open").slice(-2);
    assert.ok(queue?.key === `queue-day:${DAY}` && details?.key === `run-panel:${run}` && queue.request < details.request);
    const day = projection.buildLaneDay(DAY);
    const seq = ++day.f.position;
    const view = { key: `run-panel:${run}` as const, body: "next-worker-lifetime", pinned: true };
    emit({ ...live, seq, acknowledged: queue.request, views: [
      { key: `queue-day:${DAY}`, body: JSON.stringify(day), pinned: true, processRevision: revision }, view,
    ] });
    const full = await connection.next();
    assert.ok(full?.type === "snapshot" && full.position === seq);
    assert.deepEqual(panelRevisions(full.rows), [99]);
    const queueOnly = await next.next();
    assert.ok(queueOnly?.type === "snapshot" && queueOnly.position === seq);
    assert.deepEqual(panelRevisions(queueOnly.rows), []);
    emit({ ...live, seq, acknowledged: details.request, views: [view] });
    assert.deepEqual(panelRevisions(changeOf(await next.next()).rows), [99]);
    assert.equal(connection.pending, 0);
  } finally {
    hub.close();
    await world.dispose();
  }
});

async function verifyPanelOpening(refresh: boolean, cachedBehindQueue = false) {
  const world = await makeWorld(), timers = manualTimers(), recovery = refresh && cachedBehindQueue;
  if (cachedBehindQueue) queuedEventOf(world, { seed: 1 });
  const run = RunIdSchema.parse(uuidOf(1)), key = `run-panel:${run}` as const;
  const { emit, live, stream, listeners, requests } = syntheticModel(world.projection.position());
  const prior = { key, body: "1", pinned: false, bodySeq: live.seq - 1 };
  emit({ ...live, views: cachedBehindQueue && !recovery ? [prior] : [] });
  let revision = 1;
  const read = vi.fn(async () => {
    assert.equal(requests.some(request => request.kind === "model-open" && request.key === key), false);
    if (refresh) revision += 1;
    if (recovery) {
      const owner = new AbortController();
      const temporary = stream.model.open(key, owner.signal);
      emit({ ...live, views: [{ ...prior, pinned: true }] });
      await temporary;
      owner.abort();
      throw new DashboardReadModelError();
    }
    return panelOf(run, 1);
  });
  const panel = vi.fn(async (id: RunId, body: string) => panelOf(id, Number(body)));
  const modelStream = { ...stream, panel, queueFacts: () => ({ revision, facts: {} }), runFacts: () => String(revision) };
  const hub = createDashboardStreamHub({ projection: world.projection, modelStream, schedule: timers.schedule, backfillGaps: { detected: () => assert.fail("unexpected gap") },
    runPanels: { read, describeRefusal: failureStatus } });
  try {
    assert.equal(listeners.size, 1);
    const connection = await hub.connect({ day: DAY, run });
    const snapshot = await openingSnapshot(connection, recovery);
    const opened = requests.findLast(request => request.kind === "model-open" && request.key === key);
    assert.ok(opened?.kind === "model-open");
    assert.equal(opened.facts, String(revision));
    const view = { key, body: String(revision), pinned: true };
    const frame = { ...live, seq: snapshot.position, acknowledged: opened.request, views: [view] };
    if (cachedBehindQueue) {
      assert.ok(snapshot.position > 0 && opened.minimumPosition === (recovery ? snapshot.position : prior.bodySeq));
      if (!recovery) emit({ ...frame, views: [{ ...prior, pinned: true }] });
      assert.deepEqual([connection.pending, panel.mock.calls.length], [0, 0]);
      frame.views = [{ ...view, body: "2" }];
    }
    const retryPanelOpening = async () => {
      timers.fireOldest();
      await Promise.resolve();
      const retry = requests.findLast(item => item.kind === "model-open" && item.key === key);
      assert.ok(retry?.kind === "model-open" && retry.request > opened.request && retry.minimumPosition === snapshot.position);
      emit({ ...frame, views: [] });
      await Promise.resolve();
      assert.equal(panel.mock.calls.length, 0);
      frame.acknowledged = retry.request;
    };
    if (recovery) await retryPanelOpening();
    emit(frame);
    const expectedReads = Number(refresh || cachedBehindQueue) + Number(recovery);
    for (let remaining = expectedReads; remaining > 0; remaining--) {
      assert.equal(connection.pending, remaining);
      const updated = changeOf(await connection.next());
      assert.equal(updated.position, snapshot.position);
      assert.deepEqual(panelRevisions(updated.rows), [2]);
    }
    emit(frame);
    assert.deepEqual([connection.pending, read.mock.calls.length, panel.mock.calls.length], [0, 1, expectedReads]);
    for (let offset = 1; offset <= 3; offset++) emit({ ...frame, seq: frame.seq + offset, views: [{ ...frame.views[0], bodySeq: frame.seq + offset }] });
    assert.deepEqual([connection.pending, panel.mock.calls.length], [0, expectedReads]);
    emit({ ...frame, seq: frame.seq + 3, views: [{ ...view, body: "99", bodySeq: frame.seq + 2 }] });
    assert.deepEqual([connection.pending, panel.mock.calls.length], [0, expectedReads]);
  } finally {
    hub.close();
    await world.dispose();
  }
}
it.each([true, false])("reconciles the first same-sequence panel when worker facts change before pinning (%s)", refresh => verifyPanelOpening(refresh));
it.each([false, true])("keeps an older acknowledged panel as the baseline for a subsequent panel at the Queue sequence (recovering %s)", refresh => verifyPanelOpening(refresh, true));
it.each([false, true])("won't release an overflow reset during rebuild (overflow already pending %s)", async pendingBeforeRebuild => {
  const world = await makeWorld();
  const { emit, live, stream, listeners } = syntheticModel(world.projection.position());
  emit(live);
  let notify: () => void = () => assert.fail("missing notification subscription");
  const overflow = () => { for (let index = 0; index < 3; index += 1) notify(); };
  const hub = createDashboardStreamHub({ projection: world.projection, maxPending: 2,
    backfillGaps: { detected: () => assert.fail("unexpected gap") }, modelStream: stream,
    notificationList: { read: () => [], onChange(listener) {
      notify = listener;
      return () => {};
    } } });
  let delivery: Promise<unknown> | undefined;
  try {
    assert.equal(listeners.size, 1);
    const connection = await hub.connect({ day: DAY });
    if (pendingBeforeRebuild) overflow();
    emit({ state: "rebuilding" });
    const delivered: unknown[] = [];
    const waiting = connection.next();
    delivery = Promise.allSettled([waiting.then(message => delivered.push(message))]);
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
    await delivery;
    await world.dispose();
  }
});

it.each([false, true])("recovers a pushed panel and a missing note through the model without a panel lane read (refresh in flight %s)", async refresh => {
  const world = await makeWorld();
  queuedEventOf(world, { seed: 1 });
  claimRunOf(world, 1);
  const run = RunIdSchema.parse(uuidOf(1));
  const { emit, live, stream, listeners, requests } = syntheticModel(world.projection.position());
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
    assert.equal(listeners.size, 1);
    const connection = await hub.connect({ day: DAY, run });
    await openingSnapshot(connection);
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
    const releases = () => requests.filter(item => item.kind === "model-release" && item.openId === recovery.request);
    let current = recovery.request;
    if (refresh) {
      revision++;
      observe({ kind: "snapshot", cursor: world.projection.takeCursor(), position: frame.seq });
      const renewed = requests.findLast(item => item.kind === "model-open" && item.key === recovery.key);
      assert.ok(renewed?.kind === "model-open" && renewed.request > current && renewed.facts === String(revision));
      current = renewed.request;
      emit({ ...older, acknowledged: recovery.request });
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(releases().length, 0);
      assert.equal(panel.mock.calls.length, 2);
      emit({ ...older, acknowledged: current, views: [{ ...older.views[0], bodySeq: frame.seq - 1 }] });
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(releases().length, 0);
      assert.equal(panel.mock.calls.length, 2);
    }
    emit({ ...frame, acknowledged: current });
    assert.deepEqual(panelRevisions(changeOf(await connection.next()).rows), [2]);
    assert.equal(releases().length, 1);
    assert.equal(panel.mock.calls.length, 3);
    assert.equal(read.mock.calls.length, 0);
  } finally {
    hub.close();
    await world.dispose();
  }
});

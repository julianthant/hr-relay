import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { NotificationTriggerEventSchema } from "../../../../../src/rules/notifications/notification-triggers.js";
import { RunClaimTokenSchema } from "../../../../../src/models/run/worker.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { startNotificationPolling } from "../../../../../src/backend/app/composition/dashboard/notifications.js";
import { readNotificationSources } from "../../../../support/helpers/backend/notification-source-oracle.js";
import { createNotificationObserver } from "../../../../../src/backend/runs/notifications/observation.js";
import type { StartupCleanup } from "../../../../../src/backend/app/composition/dashboard/runtime-contracts.js";
import { createDebugEventWriter } from "../../../../../src/backend/logs/debug-events.js";
import { createNoteTimelineWriter } from "../../../../../src/backend/storage/events/note-timeline-writer.js";
import { startLogWriter } from "../../../../../src/backend/storage/events/log-writer.js";
import { createWorkerLogChannel } from "../../../../../src/backend/runtime/workers/worker-child-channel.js";
import { createWorkerLogReceiver } from "../../../../../src/backend/runtime/workers/worker-ipc-router.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { createDashboardStreamHub } from "../../../../../src/backend/transports/http/subscriptions/dashboard-stream.js";
import { runRecordOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { createNotificationCompositionTestWorld } from "../../../../support/helpers/backend/notification-composition-world.js";
import { AuthorityDatabase } from "../../../../support/helpers/synthetic-storage-admission.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { bindFixtureLogFiles, captureLogs } from "../../../../support/helpers/storage/captured-logs.js";
import { trustWorld } from "../../../../support/helpers/backend/trust-authority-fixture.js";
import { COPY_OBSERVATION, countPositionReads, fixtureProjection, startFixtureTimeline } from "./timeline-projection-fixture.js";

it("persists diagnostic retention failures without private exception text", async () => {
  const f = await trustWorld();
  const { database, world: { projection } } = f;
  const { debug, unbind } = captureLogs(database);
  const startupCleanups: StartupCleanup[] = [];
  const fail = vi.spyOn(database.custody, "sweepOrdinaryDiagnostics").mockImplementation(() => {
    throw new Error("synthetic failure reading /private-fixture/retained-attachment");
  });
  try {
    await startFixtureTimeline(f, projection, startupCleanups);
    const records = debug().filter(({ payload }) =>
      payload.kind === "debug" && payload.event.area === "diagnostic-retention");
    expect(records).toHaveLength(1);
    expect(records[0]?.payload).toMatchObject({ kind: "debug", event: {
      category: "boot", phase: "failed", area: "diagnostic-retention", reason: "purge-failed",
    } });
    expect(JSON.stringify(records)).not.toMatch(/private-fixture|synthetic failure reading/u);
  } finally {
    for (const cleanup of startupCleanups.reverse()) await cleanup();
    fail.mockRestore();
    unbind();
    await f.dispose();
  }
});

it("closes the timeline on an operator-sized synthetic store without using its cold read", async () => {
  const f = await trustWorld();
  const { database, profile, world: { clock } } = f;
  const faults: Error[] = [];
  const logs = startLogWriter({ statePath: profile.path, root: profile.stateRoot, onFault: error => faults.push(error) });
  const unbind = database.bindLogPublisher(logs.publish, "writer-thread");
  const loggingRepository = database.authority.timelineEvents;
  const noteWriter = createNoteTimelineWriter({ repository: loggingRepository, clock });
  const debugEvents = createDebugEventWriter({ enqueue: logs.appendDebug, clock, build: "test" });
  const startupCleanups: StartupCleanup[] = [];
  const start = async () => {
    const projection = fixtureProjection(f);
    const poll = projection.pollBackground.bind(projection);
    let readMs: number | undefined;
    vi.spyOn(projection, "pollBackground").mockImplementationOnce((read, now, changed) => poll(async request => {
      const started = performance.now();
      const page = await read(request);
      readMs ??= performance.now() - started;
      return page;
    }, now, changed));
    const runtime = await startFixtureTimeline(f, projection, startupCleanups, { logs, debugEvents });
    return { runtime, projection, readMs: () => readMs };
  };
  try {
    const runCount = 1600, notesPerRun = 13;
    await logs.ready;
    database.withAuthorityTransaction(repositories => {
      for (let seed = 1; seed <= runCount; seed++) {
        const run = runRecordOf({ seed, enqueuedAt: clock.now().toISOString() });
        repositories.runs.enqueue(run);
        const { workflow, runId, traceId, attempt } = run.envelope;
        for (let note = 0; note < notesPerRun; note++) {
          noteWriter.emitNote({ workflow, address: { runId, traceId, attempt, spanPath: traceId }, level: "step", message: "Fixture note" });
        }
      }
    });
    await logs.flush();
    using sidecar = new DatabaseSync(join(profile.stateRoot, "timeline.db"), { readOnly: true });
    expect(sidecar.prepare("SELECT count(*) AS count FROM timeline_events WHERE kind='note'").get()?.count).toBe(runCount * notesPerRun);
    const first = await start();
    await first.runtime.settled();
    expect(first.projection.health().state).toBe("live");
    expect(first.readMs()).toBeDefined();
    await first.runtime.stopTimeline();
    const cold = await start(), began = performance.now();
    await cold.runtime.stopTimeline();
    const stopMs = performance.now() - began;
    console.info("Timeline cold-read and stop timings", { runs: runCount, notes: runCount * notesPerRun,
      firstReadMs: first.readMs(), stopMs, stoppedReadMs: cold.readMs() });
    expect(cold.readMs()).toBeUndefined();
    expect(faults).toEqual([]);
  } finally {
    try { for (const cleanup of startupCleanups.reverse()) await cleanup(); }
    finally {
      vi.restoreAllMocks();
      unbind();
      try { await logs.close(); } finally { await f.dispose(); }
    }
  }
});

it("publishes a committed worker note while the timeline read is in flight", async () => {
  const f = await trustWorld();
  const { database, world: { clock }, profile } = f;
  const loggingRepository = database.authority.timelineEvents;
  const projection = fixtureProjection(f);
  const startupCleanups: StartupCleanup[] = [];
  const faults: Error[] = [];
  const logs = startLogWriter({ statePath: profile.path, root: profile.stateRoot, onFault: error => faults.push(error) });
  const child = createWorkerLogChannel();
  const receiver = createWorkerLogReceiver(logs, message => child.receive(message), child.fail);
  child.attach(message => receiver.receive(message));
  const unbind = database.bindLogPublisher(mutation => (mutation.kind === "append" ? child.publish : logs.publish)(mutation));
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const poll = projection.pollBackground.bind(projection);
  vi.spyOn(projection, "pollBackground").mockImplementationOnce((read, now, revisions) => poll(async request => {
    const page = await read(request);
    entered.resolve();
    await release.promise;
    return page;
  }, now, revisions));
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const run = f.create(824), { runId, traceId, attempt, workflow } = run.envelope;
    createTimelineEmitter({ repository: loggingRepository, clock }).emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Queued run" }));
    await child.flush();
    const runtime = await startFixtureTimeline(f, projection, startupCleanups, { logs });
    await entered.promise;
    const published: string[] = [];
    const unsubscribe = projection.onChange(change => {
      if (change.kind === "runs") published.push(...change.runIds);
    });
    const unsubscribeNotes = logs.onTimelineCommitted(notes => {
      for (const { payload } of notes) {
        if (payload.kind === "note") published.push(payload.note.message);
      }
    });
    try {
      runtime.noteWriter.emitNote({ workflow, address: { runId, attempt, traceId, spanPath: traceId },
        level: "step", message: "Worker note committed while Logs is open" });
      expect(published).toEqual([]);
      await logs.waitForPending();
      expect(published).toEqual(["Worker note committed while Logs is open"]);
      release.resolve();
      await runtime.settled();
      expect(published).toEqual(["Worker note committed while Logs is open", runId]);
      expect(faults).toEqual([]);
    } finally { unsubscribeNotes(); unsubscribe(); }
  } finally {
    release.resolve();
    vi.useRealTimers();
    unbind();
    try {
      for (const cleanup of startupCleanups.reverse()) await cleanup();
    } finally {
      try { await logs.close(); } finally { await f.dispose(); }
    }
  }
});

it("replays a count-neutral background task step across a dashboard reconnect", async () => {
  const f = await trustWorld();
  const { database, world: { clock } } = f;
  const fileLogs = bindFixtureLogFiles(database, f.profile), projection = fixtureProjection(f);
  const loggingRepository = database.authority.timelineEvents, startupCleanups: StartupCleanup[] = [];
  const detected = vi.fn(() => { throw new Error("step-only reconnect created a backfill gap"); });
  const hub = createDashboardStreamHub({ projection, backfillGaps: { detected } });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const run = f.create(823), { runId, traceId, attempt, workflow } = run.envelope;
    const writer = createTimelineEmitter({ repository: loggingRepository, clock });
    writer.emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Queued run" }));
    const runtime = await startFixtureTimeline(f, projection, startupCleanups, { logs: fileLogs.logs });
    await runtime.settled();
    projection.refreshRun(runId);
    const claim = database.authority.runs.claimNext({ workflow, workerId: f.workerId, now: clock.now().toISOString() });
    assert.ok(claim.state === "claimed" && claim.run.envelope.runId === runId, "fixture run was not claimed");
    projection.ingestAuthority();
    const day = searchPartitionDay(clock.now());
    const first = await hub.connect({ day });
    const lastEventId = projection.cursor(), lastProjectionGeneration = projection.generation();
    first.close();
    clock.advanceWall(20);
    const fence = RunClaimTokenSchema.parse({ workerId: f.workerId, claimGeneration: claim.run.claimGeneration });
    database.authority.runStateFacts.step(runId, fence, { kind: "step-started", attempt, execution: `${traceId}/searching#1`,
      at: IsoInstantSchema.parse(clock.now().toISOString()), name: "searching" });
    writer.emit({ t: "span.started", kind: "task", ts: clock.now().toISOString(), workflow, runId, traceId, attempt, spanPath: `${traceId}/searching#1`, parentSpanPath: traceId, name: "searching" });
    vi.advanceTimersByTime(250);
    await runtime.settled();
    const resumed = await hub.connect({ day, lastEventId, lastProjectionGeneration });
    expect(resumed.initial.map(event => event.type)).toEqual(["hello", "health", "change", "change"]);
    expect(detected).not.toHaveBeenCalled();
    resumed.close();
    const publications: string[] = [];
    const unsubscribe = projection.onChange(change => { if (change.kind !== "runs") publications.push(change.kind); });
    const cancelRequested = f.cancel(claim.run, 825);
    const canceled = f.service.terminalize({ kind: "cancelled", commandId: randomUUID(), runId, expectedVersion: cancelRequested.version,
      claim: fence, endedAt: clock.now().toISOString() }, personLookupDescriptor);
    expect(canceled.state).toBe("applied");
    vi.advanceTimersByTime(250);
    await runtime.settled();
    expect(publications).toEqual(["snapshot"]);
    {
      const next = f.create(827), now = clock.now().toISOString(), workerId = f.workerId;
      writer.emit(runQueuedSpanEvent({ run: next, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Named lifecycle run" }));
      const nextClaim = database.authority.runs.claimNext({ workflow, workerId, now });
      assert.ok(nextClaim.state === "claimed" && nextClaim.run.envelope.runId === next.envelope.runId, "fixture run was not claimed");
      const claimIdentity = RunClaimTokenSchema.parse({ workerId, claimGeneration: nextClaim.run.claimGeneration }), claimTimes = { workerId, claimedAt: now, heartbeatAt: now };
      const validating = database.authority.runs.transition({ runId: next.envelope.runId, expectedVersion: nextClaim.run.version, claim: claimIdentity, now, lifecycle: { state: "validating", ...claimTimes } });
      assert.ok(validating.state === "applied", "fixture run did not enter validation");
      expect(database.authority.runs.transition({ runId: next.envelope.runId, expectedVersion: validating.run.version, claim: claimIdentity, now,
        lifecycle: { state: "running", currentNodeId: "searching", ...claimTimes } }).state).toBe("applied");
      const stored = f.service.read(next.envelope.runId);
      assert.ok(stored.state === "present", "named lifecycle run was not stored");
      expect(stored.run.lifecycle).toMatchObject({ state: "running", currentNodeId: "searching" });
      vi.advanceTimersByTime(250);
      await runtime.settled();
      expect(projection.queueSurface(next.envelope.runId)?.pipeline).toContainEqual({ id: "searching", label: "Search for person", state: "active" });
      const cancelRequested = f.cancel(stored.run, 828);
      expect(f.service.terminalize({ kind: "cancelled", commandId: randomUUID(), runId: next.envelope.runId,
        expectedVersion: cancelRequested.version, claim: claimIdentity, endedAt: now }, personLookupDescriptor).state).toBe("applied");
      vi.advanceTimersByTime(250);
      await runtime.settled();
    }
    publications.length = 0;
    const captured = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const poll = projection.pollBackground.bind(projection);
    const background = vi.spyOn(projection, "pollBackground");
    background.mockImplementationOnce((read, now, changed) => poll(async request => {
      const page = await read(request);
      captured.resolve();
      await release.promise;
      return page;
    }, now, changed));
    clock.advanceMonotonic(60_000);
    vi.advanceTimersByTime(250);
    await Promise.race([captured.promise, runtime.settled().then(() => {
      throw new Error(`background poll did not capture the pre-command page (${String(background.mock.calls.length)} polls, ${projection.logHealth().lastError ?? "no log error"})`);
    })]);
    let next: ReturnType<typeof f.create>;
    try {
      next = f.create(826);
      writer.emit(runQueuedSpanEvent({ run: next, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Next queued run" }));
      projection.ingestAuthority();
      projection.ingestFromTimeline();
      expect(publications).toEqual(["snapshot"]);
      vi.advanceTimersByTime(250);
    } finally { release.resolve(); }
    const commandCursor = projection.cursor();
    await runtime.settled();
    unsubscribe();
    expect(publications).toEqual(["snapshot"]);
    const afterCommand = await hub.connect({ day, lastEventId: commandCursor, lastProjectionGeneration });
    expect(afterCommand.initial.map(event => event.type)).toEqual(["hello", "health", "change"]);
    expect(detected).not.toHaveBeenCalled();
    const now = clock.now().toISOString(), workerId = f.workerId;
    const nextClaim = database.authority.runs.claimNext({ workflow, workerId, now });
    assert.ok(nextClaim.state === "claimed", "fixture run was not claimed");
    const claimIdentity = RunClaimTokenSchema.parse({ workerId, claimGeneration: nextClaim.run.claimGeneration }), claimTimes = { workerId, claimedAt: now, heartbeatAt: now };
    const validating = database.authority.runs.transition({ runId: next.envelope.runId, expectedVersion: nextClaim.run.version, claim: claimIdentity, now, lifecycle: { state: "validating", ...claimTimes } });
    assert.ok(validating.state === "applied", "fixture run did not enter validation");
    const capturedValidation = Promise.withResolvers<void>(), releaseValidation = Promise.withResolvers<void>();
    background.mockImplementationOnce((read, now, changed) => poll(async request => {
      const page = await read(request);
      capturedValidation.resolve();
      await releaseValidation.promise;
      return page;
    }, now, changed));
    vi.advanceTimersByTime(250);
    await Promise.race([capturedValidation.promise, runtime.settled().then(() => { throw new Error("background poll did not capture the validation page"); })]);
    try {
      expect(afterCommand.pending).toBe(1);
      const validation = await afterCommand.next();
      assert.ok(validation?.type === "snapshot", "authority did not publish the validating run");
      expect(validation.payload.queueSurfaces.find(row => row.runId === next.envelope.runId)?.rowRevision).toBe(validating.run.version);
      expect(database.authority.runs.transition({ runId: next.envelope.runId, expectedVersion: validating.run.version, claim: claimIdentity, now,
        lifecycle: { state: "running", ...claimTimes } }).state).toBe("applied");
      vi.advanceTimersByTime(250);
    } finally { releaseValidation.resolve(); }
    await runtime.settled();
    expect(afterCommand.pending).toBe(2);
    const patch = await afterCommand.next();
    assert.ok(patch?.type === "change" && patch.day !== undefined, "authority did not publish the new run revision");
    expect(patch.day.target.rowRevision).toBe(validating.run.version + 1);
    const running = await afterCommand.next();
    afterCommand.close();
    assert.ok(running?.type === "snapshot", "worker authority did not publish running status");
    expect(running.payload.queueSurfaces.find(row => row.runId === next.envelope.runId)).toMatchObject({ status: "running", rowRevision: validating.run.version + 1 });
    expect(running.payload.queueSurfaces.find(row => row.runId === next.envelope.runId)?.pipeline).toContainEqual({ id: "searching", label: "Search for person", state: "pending" });
    const address = { ts: now, workflow, runId: next.envelope.runId, attempt: next.envelope.attempt, traceId: next.envelope.traceId };
    database.authority.runStateFacts.step(address.runId, claimIdentity, { kind: "step-started", attempt: address.attempt,
      execution: `${address.traceId}/searching#1`, at: IsoInstantSchema.parse(now), name: "searching" });
    writer.emit({ ...address, t: "run.claimed", workerId, spanPath: address.traceId });
    writer.emit({ ...address, t: "span.started", kind: "task", spanPath: `${address.traceId}/searching#1`, parentSpanPath: address.traceId, name: "searching" });
    vi.advanceTimersByTime(250);
    await runtime.settled();
    const afterClaim = await hub.connect({ day, lastEventId: running.cursor, lastProjectionGeneration });
    expect(afterClaim.initial.map(event => event.type)).toEqual(["hello", "health", "change", "change"]);
    const replayed = afterClaim.initial[2];
    assert.ok(replayed?.type === "change" && replayed.day?.operation === "replace-queue-surface", "step replay did not replace the queue surface");
    expect(replayed.day.replacement.pipeline).toContainEqual({ id: "searching", label: "Search for person", state: "active" });
    expect(detected).not.toHaveBeenCalled();
    afterClaim.close();
  } finally {
    hub.close();
    for (const cleanup of startupCleanups.reverse()) await cleanup();
    vi.useRealTimers();
    fileLogs.close();
    await f.dispose();
  }
});

it("folds a peer timeline commit on the next tick while the first worker page is pending", async () => {
  const f = await trustWorld();
  const { database, world: { clock } } = f;
  const projection = fixtureProjection(f);
  const loggingRepository = database.authority.timelineEvents;
  const startupCleanups: StartupCleanup[] = [];
  const release = Promise.withResolvers<void>();
  const poll = projection.pollBackground.bind(projection);
  vi.spyOn(projection, "pollBackground").mockImplementationOnce((read, now, changed) => poll(async request => {
    await release.promise;
    return read(request);
  }, now, changed));
  const peer = new DatabaseSync(f.profile.path);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const run = f.create(824), { workflow, runId, traceId, attempt } = run.envelope;
    createTimelineEmitter({ repository: loggingRepository, clock }).emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Queued run" }));
    const sourceId = randomUUID(), ts = clock.now().toISOString();
    createTimelineEmitter({ repository: loggingRepository, clock, uuid: () => sourceId }).emit({
      t: "data.observed", ts, observedAt: ts, runId, workflow, traceId, attempt,
      spanPath: `${traceId}/searching#1.1`, nodeId: "searching", taskId: "ucpath/search-person-org",
      points: [{ direction: "read", field: "selection", values: [
        { key: "selection.status", state: "allowed", classification: "safe-diagnostic", transform: "allow", value: "resolved" },
      ] }],
    });
    const runtime = await startFixtureTimeline(f, projection, startupCleanups);
    const touched: string[][] = [];
    const unsubscribe = projection.onChange(change => { if (change.kind === "runs") touched.push([...change.runIds]); });
    const eventId = randomUUID(), started = performance.now();
    expect(peer.prepare(COPY_OBSERVATION).run(eventId, eventId, sourceId).changes).toBe(1);
    vi.advanceTimersByTime(250);
    expect(touched).toEqual([[runId]]);
    expect(250 + performance.now() - started).toBeLessThanOrEqual(1000);
    release.resolve();
    await runtime.settled();
    expect(touched).toEqual([[runId]]);
    expect(projection.health().state).toBe("live");
    unsubscribe();
  } finally {
    release.resolve();
    for (const cleanup of startupCleanups.reverse()) await cleanup();
    peer.close();
    vi.useRealTimers();
    await f.dispose();
  }
});

it("recovers after a background worker exits and stops cleanly after the replacement exits", async () => {
  const f = await trustWorld();
  const { world: { clock } } = f;
  const projection = fixtureProjection(f);
  const startupCleanups: StartupCleanup[] = [];
  const post: unknown = Reflect.get(Worker.prototype, "postMessage");
  if (typeof post !== "function") throw new Error("fixture worker postMessage missing");
  const workers = new Set<Worker>();
  let hold = false;
  const intercept = vi.spyOn(Worker.prototype, "postMessage").mockImplementation(function (this: Worker, ...args) {
    if (args[0] !== null) {
      workers.add(this);
      if (hold) return;
    }
    Reflect.apply(post, this, args);
  });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const runtime = await startFixtureTimeline(f, projection, startupCleanups);
    await runtime.settled();
    const generation = projection.generation();
    const crash = async () => {
      const worker = [...workers].at(-1);
      expect(worker).toBeDefined();
      if (worker === undefined) throw new Error("expected an active fixture worker");
      hold = true;
      clock.advanceMonotonic(60_000);
      vi.advanceTimersByTime(250);
      await worker.terminate();
      await runtime.settled();
      const health = projection.logHealth();
      expect(health.state).toBe("degraded");
      expect(health.lastError).toContain("dashboard-background-worker-exited");
      expect(projection.health().state).toBe("live");
      hold = false;
    };
    await crash();
    vi.advanceTimersByTime(250);
    await runtime.settled();
    expect(workers.size).toBe(2);
    expect(projection.logHealth().state).toBe("live");
    expect(projection.generation()).toBe(generation);
    await crash();
    await expect(runtime.stopTimeline()).resolves.toBeUndefined();
  } finally {
    for (const cleanup of startupCleanups.reverse()) await cleanup();
    intercept.mockRestore();
    vi.useRealTimers();
    await f.dispose();
  }
});

it("counts timeline position reads through the first idle minute including the safety tick", async () => {
  const f = await trustWorld();
  const startupCleanups: StartupCleanup[] = [];
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const runtime = await startFixtureTimeline(f, fixtureProjection(f), startupCleanups);
    await runtime.settled();
    const reads = countPositionReads();
    try {
      vi.advanceTimersByTime(59_750);
      expect(reads.counts()).toEqual({ data: 239, cursor: 239, schema: 239 });
      f.world.clock.advanceMonotonic(60_000);
      vi.advanceTimersByTime(250);
      expect(reads.counts()).toEqual({ data: 241, cursor: 242, schema: 242 });
    } finally {
      reads.restore();
    }
    await runtime.settled();
  } finally {
    for (const cleanup of startupCleanups.reverse()) await cleanup();
    vi.useRealTimers();
    await f.dispose();
  }
});

it.each([true, false])("counts notification position reads over an idle minute and one change with lane ownership %s", async sourceReadOnLane => {
  const { fixture, seedRun } = createNotificationCompositionTestWorld();
  const f = await fixture();
  const read = vi.fn(() => ({ observations: [], diagnostics: [] }));
  const observer = createNotificationObserver({ inbox: f.inbox, read, health: async () => {} });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const timer = startNotificationPolling(f.db, f.clock, { ...observer, ...(sourceReadOnLane ? { sourceReadOnLane } : {}), healthDueAt: () => Infinity });
  const reads = countPositionReads();
  try {
    await vi.advanceTimersByTimeAsync(0);
    read.mockClear();
    await vi.advanceTimersByTimeAsync(59_000);
    f.clock.advanceMonotonic(60_000);
    await vi.advanceTimersByTimeAsync(1000);
    const idle = sourceReadOnLane ? 0 : 59;
    expect(reads.counts()).toEqual({ data: idle, cursor: idle, schema: idle });
    expect(read).toHaveBeenCalledTimes(sourceReadOnLane ? 60 : 1);
    seedRun(f, runRecordOf({ seed: 7, lifecycle: { state: "queued" } }));
    reads.reset();
    read.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    const changed = sourceReadOnLane ? 0 : 2;
    expect(reads.counts()).toEqual({ data: changed, cursor: changed, schema: changed });
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    reads.restore();
    clearInterval(timer);
    await observer.stop();
    vi.useRealTimers();
    await f.close();
  }
});

it("publishes a peer commit on the next tick while an earlier publication is still in flight", async () => {
  const { fixture, seedRun } = createNotificationCompositionTestWorld();
  const f = await fixture();
  const peer = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "notification-peer" }, { clock: f.clock });
  const gate = (seed: number) => runRecordOf({ seed, lifecycle: { state: "parked-gate", gateId: "confirm",
    parkedAt: f.clock.now().toISOString(), resumeAt: "collect" } });
  const first = seedRun(f, gate(1));
  const release = Promise.withResolvers<void>();
  const read = vi.fn(() => readNotificationSources(f.db));
  const publish = vi.fn(f.inbox.publish.bind(f.inbox)).mockImplementationOnce(async (event, source) => {
    await release.promise;
    return f.inbox.publish(event, source);
  });
  const observer = createNotificationObserver({ inbox: { publish }, read, health: async () => {} });
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const timer = startNotificationPolling(f.db, f.clock, { ...observer, healthDueAt: () => Infinity });
  const assertHeld = vi.spyOn(RuntimeLifetimeLock.prototype, "assertHeld");
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledTimes(1);
    assertHeld.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(assertHeld).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    const second = seedRun({ ...f, db: peer }, gate(2));
    await vi.advanceTimersByTimeAsync(1000);
    const links = () => f.inbox.list("local-operator").flatMap(row => row.links);
    expect(links()).toContainEqual({ kind: "run", runId: second.envelope.runId });
    expect(links()).not.toContainEqual({ kind: "run", runId: first.envelope.runId });
    expect(publish).toHaveBeenCalledTimes(2);
    release.resolve();
    await observer.stop();
    expect(links()).toContainEqual({ kind: "run", runId: first.envelope.runId });
    expect(observer.status()).toEqual({ state: "stopped", pending: 0 });
  } finally {
    assertHeld.mockRestore();
    clearInterval(timer);
    release.resolve();
    await observer.stop();
    vi.useRealTimers();
    peer.close();
    await f.close();
  }
});

it.each(["delayed", "retried"])("folds the fourth occurrence after a %s third occurrence in the same inbox row", async mode => {
  const { fixture, seedRun } = createNotificationCompositionTestWorld();
  const f = await fixture();
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const occurrence = (count: number) => {
    const { runId, workflow } = seedRun(f, runRecordOf({ seed: count })).envelope;
    return {
      event: NotificationTriggerEventSchema.parse({ kind: "repeating-failure", runId, workflowId: workflow, failureId: randomUUID(),
        failureFingerprint: "a".repeat(64), occurrences: count, threshold: 3 }),
      source: { identity: String(count).repeat(64), occurredAt: f.clock.now().toISOString() },
    };
  };
  const observations = [occurrence(3)];
  const publish = vi.fn(f.inbox.publish.bind(f.inbox)).mockImplementationOnce(async (event, source) => {
    started.resolve();
    await release.promise;
    if (mode === "retried") throw new Error("synthetic publication failure");
    return f.inbox.publish(event, source);
  });
  const observer = createNotificationObserver({ read: () => ({ observations, diagnostics: [] }), inbox: { publish }, health: async () => {} });
  const published: number[] = [];
  f.inbox.onPublication(({ event }) => { if (event.kind === "repeating-failure") published.push(event.occurrences); });
  try {
    const first = observer.observeSources();
    await started.promise;
    observations.push(occurrence(4));
    const next = observer.observeSources();
    release.resolve();
    await Promise.all([first, next]);
    if (mode === "retried") {
      expect(published).toEqual([]);
      expect(observer.status()).toEqual({ state: "failed", code: "NOTIFICATION_OBSERVATION_FAILED", pending: 2 });
      observations.length = 0;
      await observer.observeSources(() => false);
    }
    expect(published).toEqual([3, 4]);
    const rows = f.inbox.list(LOCAL_OPERATOR_ACTOR_ID);
    expect(rows.map(row => row.count)).toEqual([2]);
    expect(rows[0].summary).toContain("occurred 4 times");
  } finally {
    release.resolve();
    await observer.stop();
    await f.close();
  }
});

it("records deferred log cleanup through the daily retention failure reporter", async () => {
  const f = await trustWorld(), captured = captureLogs(f.database);
  const startupCleanups: StartupCleanup[] = [], reports: (() => void)[] = [];
  try {
    await startFixtureTimeline(f, f.world.projection, startupCleanups, { logs: {
      ready: Promise.resolve(), committedRevision: () => 0, onTimelineCommitted: () => () => {},
      onPruneDeferred(report) {
        reports.push(report);
        return () => { reports.length = 0; };
      },
    } });
    expect(reports).toHaveLength(1);
    for (const report of reports) report();
    const failures = captured.debug().filter(record => record.payload.kind === "debug" && record.payload.event.area === "log-retention");
    expect(failures).toHaveLength(1);
    expect(failures[0]?.payload).toMatchObject({ kind: "debug", event: { category: "boot", phase: "failed", area: "log-retention", reason: "purge-failed" } });
  } finally {
    for (const cleanup of startupCleanups.reverse()) await cleanup();
    captured.unbind();
    await f.dispose();
  }
  expect(reports).toHaveLength(0);
});

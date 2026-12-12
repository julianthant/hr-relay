import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { admitFixtureSlot } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { AuthoritySnapshotChangedError } from "../../../../../src/backend/storage/sqlite/authority-errors.js";
import type { StartupCleanup } from "../../../../../src/backend/app/composition/dashboard/runtime-contracts.js";
import { createDebugEventWriter } from "../../../../../src/backend/logs/debug-events.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { createTimelineEmitter } from "../../../../../src/backend/storage/events/timeline-emitter.js";
import { RuntimeLifetimeLock } from "../../../../../src/backend/storage/admission/lifetime-lock.js";
import { declareProjectionWorker, workerMemberOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { bindFixtureLogFiles } from "../../../../support/helpers/storage/captured-logs.js";
import { trustWorld } from "../../../../support/helpers/backend/trust-authority-fixture.js";
import { COPY_OBSERVATION, fixtureProjection, startFixtureTimeline } from "./timeline-projection-fixture.js";

it("polls only changed projection inputs, including peer commits, lease expiry and a quiet safety pass", async () => {
  const f = await trustWorld();
  const { database, world: { clock } } = f;
  declareProjectionWorker(f.world.authority, f.workerId, 1);
  const member = workerMemberOf(f.world.authority, { workerId: f.workerId });
  const projection = fixtureProjection(f, () => [member]);
  const startupCleanups: StartupCleanup[] = [];
  const fileLogs = bindFixtureLogFiles(database, f.profile);
  const loggingRepository = database.authority.timelineEvents;
  const debugEvents = createDebugEventWriter({ repository: loggingRepository, clock, build: "test" });
  const pollBackground = projection.pollBackground.bind(projection);
  const poll = vi.spyOn(projection, "pollBackground");
  const synchronousIngest = vi.spyOn(projection, "ingestFromTimeline");
  const assertHeld = vi.spyOn(RuntimeLifetimeLock.prototype, "assertHeld");
  let revisionReads = 0;
  const track = database.changes.trackAuthorityTables.bind(database);
  vi.spyOn(database.changes, "trackAuthorityTables").mockImplementation((tables, mode) => {
    const revision = track(tables, mode);
    return () => { revisionReads += 1; return revision(); };
  });
  const lease = database.authority.duoCeremonyLeases.acquire({ credentialKey: "a".repeat(64), workerId: f.workerId,
    system: "crm", now: clock.now().toISOString(), ttlMs: 3000 });
  expect(lease.state).toBe("acquired");
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const tick = (ms: number) => {
    clock.advanceWall(ms);
    clock.advanceMonotonic(ms);
    vi.advanceTimersByTime(ms);
  };
  try {
    const debug = () => debugEvents.emit({ category: "boot", phase: "settled", correlationId: randomUUID(), area: "timeline", reason: "fixture" });
    debug();
    const runtime = await startFixtureTimeline(f, projection, startupCleanups, { logs: fileLogs.logs });
    const startupCursor = projection.cursor();
    await runtime.settled();
    expect(projection.cursor()).toBe(startupCursor);
    poll.mockClear();
    assertHeld.mockClear();
    revisionReads = 0;
    tick(500);
    expect(assertHeld).not.toHaveBeenCalled();
    debug();
    tick(250);
    expect(poll).not.toHaveBeenCalled();
    expect(revisionReads).toBe(0);
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      const copy = db.prepare("INSERT INTO debug_events(id,workflow,run_id,worker_id,occurred_at,recorded_at,retention_date,pinned,payload_json) SELECT 'peer-'||id,workflow,run_id,worker_id,occurred_at,recorded_at,retention_date,pinned,payload_json FROM debug_events ORDER BY cursor DESC LIMIT 1").run();
      db.prepare("DELETE FROM debug_events WHERE id LIKE 'peer-%'").run();
      db.close();
      if (copy.changes !== 1) throw new Error("expected one committed peer debug row");
    `, join(f.profile.stateRoot, "dashboard.db")]);
    tick(250);
    expect(poll).not.toHaveBeenCalled();
    expect(revisionReads).toBe(0);
    runtime.noteWriter.emitNote({ workflow: "person-lookup", address: { workerId: f.workerId, spanPath: f.workerId }, level: "step", message: "fixture" });
    const first = fileLogs.reader.page({ after: fileLogs.reader.highWaterMark() - 1, limit: 1 })[0];
    expect(first?.payload.kind).toBe("note");
    tick(250);
    expect(poll).toHaveBeenCalledTimes(1);
    await runtime.settled();

    loggingRepository.pruneLogs({ timelineBefore: "2099-01-01" });
    expect(fileLogs.reader.page({ after: 0, limit: 500 }).some(record => record.eventId === first?.eventId)).toBe(false);
    tick(250);
    expect(poll).toHaveBeenCalledTimes(2);
    await runtime.settled();

    const previousCursor = projection.cursor();
    const run = f.create(820);
    tick(500);
    expect(poll).toHaveBeenCalledTimes(3);
    await runtime.settled();
    expect(projection.cursor()).not.toBe(previousCursor);
    createTimelineEmitter({ repository: loggingRepository, clock }).emit(runQueuedSpanEvent({
      run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Queued run" }));
    const { runId, workflow, traceId, attempt } = run.envelope, ts = clock.now().toISOString();
    const eventId = randomUUID();
    const observation = {
      t: "data.observed", ts, observedAt: ts, runId, workflow, traceId, attempt,
      spanPath: `${traceId}/searching#1.1`, nodeId: "searching", taskId: "ucpath/search-person-org",
      points: [{ direction: "read", field: "selection", values: [
        { key: "selection.status", state: "allowed", classification: "safe-diagnostic", transform: "allow", value: "resolved" },
      ] }],
    };
    createTimelineEmitter({ repository: loggingRepository, clock, uuid: () => eventId }).emit(observation);
    expect(projection.runFold(run.envelope.runId)).toBeUndefined();
    const secondPage = Promise.withResolvers<void>(), finishPage = Promise.withResolvers<void>();
    poll.mockImplementationOnce((read, now) => pollBackground(async request => {
      if (request.through !== undefined) {
        secondPage.resolve();
        await finishPage.promise;
      }
      return read({ ...request, limit: 1 });
    }, now));
    tick(750);
    await secondPage.promise;
    try {
      expect(projection.runFold(runId)).toBeDefined();
    } finally { finishPage.resolve(); }
    await runtime.settled();
    expect(projection.runFold(run.envelope.runId)).toBeDefined();
    expect(projection.runLogSnapshot(runId).entries.map(entry => entry.line.file.path)).toEqual([`timeline:${eventId}`]);
    expect(projection.health().state).toBe("live");
    expect(poll).toHaveBeenCalledTimes(4);
    expect(synchronousIngest).not.toHaveBeenCalled();
    const leaseChanges: string[] = [];
    const unsubscribe = projection.onChange(change => leaseChanges.push(change.kind));
    const beforeExpiry = database.changeKey();
    tick(250);
    await runtime.settled();
    unsubscribe();
    expect(database.changeKey()).toEqual(beforeExpiry);
    expect(leaseChanges).toEqual(["snapshot"]);
    expect(poll).toHaveBeenCalledTimes(5);
    const touched: string[][] = [];
    const off = projection.onChange(change => { if (change.kind === "runs") touched.push([...change.runIds]); });
    runtime.noteWriter.emitNote({ workflow, address: { runId, attempt, traceId, spanPath: traceId }, level: "step", message: "fixture" });
    tick(250);
    await runtime.settled();
    off();
    expect(touched).toEqual([[runId]]);
    expect(poll).toHaveBeenCalledTimes(6);
    const captured = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    poll.mockImplementationOnce((read, now) => pollBackground(async request => {
      const page = await read(request);
      captured.resolve();
      await release.promise;
      return page;
    }, now));
    tick(60_000);
    await captured.promise;
    const peerId = randomUUID();
    const beforePeer = performance.now();
    try {
      execFileSync(process.execPath, ["--input-type=module", "-e", `
        import { DatabaseSync } from "node:sqlite";
        const db = new DatabaseSync(process.argv[1]);
        const { changes } = db.prepare(${JSON.stringify(COPY_OBSERVATION)}).run(process.argv[2], process.argv[2], process.argv[3]);
        db.close();
        if (changes !== 1) throw new Error("expected one peer observation");
      `, f.profile.path, peerId, eventId]);
      const source = fileLogs.reader.page({ after: 0, limit: 500 }).find(record => record.eventId === eventId);
      if (source === undefined) throw new Error("expected the observation in the timeline file");
      const { cursor: _cursor, ...mirrored } = source;
      fileLogs.publish({ kind: "append", record: { ...mirrored, eventId: peerId } });
      tick(250);
    } finally { release.resolve(); }
    await runtime.settled();
    expect(projection.runLogSnapshot(runId).entries.at(-1)?.line.file.path).toBe(`timeline:${peerId}`);
    expect(250 + performance.now() - beforePeer).toBeLessThanOrEqual(1000);
    const nextId = randomUUID();
    createTimelineEmitter({ repository: loggingRepository, clock, uuid: () => nextId }).emit(observation);
    tick(250);
    expect(poll).toHaveBeenCalledTimes(9);
    projection.ingestFromTimeline();
    await runtime.settled();
    expect(projection.runLogSnapshot(runId).entries.map(entry => entry.line.file.path)).toEqual([
      `timeline:${eventId}`, `timeline:${peerId}`, `timeline:${nextId}`,
    ]);
    poll.mockClear();
    assertHeld.mockClear();
    tick(60_000);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(assertHeld).toHaveBeenCalled();
    await runtime.settled();
    const second = database.withAuthorityTransaction(repositories =>
      admitFixtureSlot(repositories, "onboarding", 1, clock.now().toISOString()));
    const generation = projection.generation(), beforeRace = projection.cursor();
    const beforeLogs = projection.runLogSnapshot(runId);
    let stale = false;
    poll.mockImplementationOnce((read, now) => pollBackground(async request => {
      if (request.workerCursor !== undefined) {
        database.authority.workerSlots.setPaused({ workerId: second.workerId, paused: true, now: clock.now().toISOString() });
        try { return await read({ ...request, limit: 1 }); }
        catch (error) {
          expect(error).toMatchObject({ message: "dashboard-background-worker-cursor-stale" });
          stale = true;
          throw error;
        }
      }
      return read({ ...request, limit: 1 });
    }, now));
    tick(250);
    await runtime.settled();
    expect(stale).toBe(true);
    expect(projection.health().state).toBe("live");
    expect(projection.buildDashboardDayWire(beforeLogs.entries[0].line.file.date).queueSurfaces.map(row => row.runId)).toContain(runId);
    expect(projection.runLogSnapshot(runId)).toEqual(beforeLogs);
    tick(250);
    await runtime.settled();
    expect(poll).toHaveBeenCalledTimes(3);
    expect(projection.generation()).toBe(generation);
    expect(projection.cursor()).not.toBe(beforeRace);

    let mismatched = false;
    poll.mockClear();
    poll.mockImplementationOnce((_read, now) => pollBackground(() => {
      mismatched = true;
      return Promise.reject(new AuthoritySnapshotChangedError());
    }, now));
    tick(60_000);
    await runtime.settled();
    expect(mismatched).toBe(true);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(projection.health().state).toBe("live");
    tick(250);
    await runtime.settled();
    expect(poll).toHaveBeenCalledTimes(2);
    expect(projection.health().state).toBe("live");
    expect(projection.generation()).toBe(generation);
    expect(projection.buildDashboardDayWire(beforeLogs.entries[0].line.file.date).queueSurfaces.map(row => row.runId)).toContain(runId);
    await runtime.stopTimeline();
    expect(synchronousIngest).toHaveBeenCalledTimes(1);
  } finally {
    for (const cleanup of startupCleanups.reverse()) await cleanup();
    vi.useRealTimers(); vi.restoreAllMocks();
    fileLogs.close();
    await f.dispose();
  }
});

it("degrades on a refused peer snapshot and rebuilds after the peer repairs it", async () => {
  const f = await trustWorld();
  const { database, world: { clock } } = f;
  const projection = fixtureProjection(f);
  const loggingRepository = database.authority.timelineEvents;
  const startupCleanups: StartupCleanup[] = [];
  const peer = new DatabaseSync(f.profile.path);
  const fileLogs = bindFixtureLogFiles(database, f.profile);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  try {
    const runtime = await startFixtureTimeline(f, projection, startupCleanups, { logs: fileLogs.logs });
    const startupCursor = projection.cursor();
    const run = f.create(821);
    await runtime.settled();
    expect(projection.cursor()).not.toBe(startupCursor);
    const generation = projection.generation();
    peer.exec("CREATE TABLE unexpected_peer_table (id INTEGER)");
    const poll = projection.pollBackground.bind(projection);
    const reads = vi.spyOn(projection, "pollBackground");
    for (let attempt = 0; attempt < 2; attempt++) {
      vi.advanceTimersByTime(250);
      await runtime.settled();
      expect(reads).toHaveBeenCalledTimes(attempt + 1);
      const health = projection.health();
      expect(health.state).toBe("degraded");
      expect(health.lastError).toBe("authority rebuild failed: run-search-index-rebuild-required");
      expect(projection.logHealth().lastError).toBe("timeline background read failed: authority-native-schema-shape-mismatch");
    }
    peer.exec("DROP TABLE unexpected_peer_table");
    const writer = createTimelineEmitter({ repository: loggingRepository, clock });
    const { runId, workflow, traceId, attempt } = run.envelope;
    clock.advanceWall(1000);
    writer.emit({ t: "run.claimed", ts: clock.now().toISOString(), runId, workflow, traceId, attempt, spanPath: traceId, workerId: f.workerId });
    writer.emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Queued run" }));
    reads.mockImplementationOnce((read, now) => poll(request => read({ ...request, limit: 1 }), now));
    vi.advanceTimersByTime(250);
    await runtime.settled();
    expect(projection.health().state).toBe("live");
    expect(projection.generation()).toBeGreaterThan(generation);
    expect(projection.runFold(runId)?.claimedBy).toBe(f.workerId);
  } finally {
    for (const cleanup of startupCleanups.reverse()) await cleanup();
    peer.exec("DROP TABLE IF EXISTS unexpected_peer_table");
    peer.close();
    vi.useRealTimers();
    fileLogs.close();
    await f.dispose();
  }
});

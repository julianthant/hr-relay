import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { createDebugEventWriter } from "../../../src/backend/logs/debug-events.js";
import { requireLifecycleApplied } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { createNoteTimelineWriter } from "../../../src/backend/storage/events/note-timeline-writer.js";
import { openDashboardLogReader, openTimelineLogReader } from "../../../src/backend/storage/sqlite/profile-local-databases.js";
import type { TimelineEventRecord } from "../../../src/models/events/timeline.js";
import { runClaim, RunRecordSchema, type RunRecord } from "../../../src/models/run/record.js";
import { testRunService, testWorkerLifetime, testWorkerPorts } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { openAuthorityHarness, personLookupQueuedRun } from "../../support/helpers/phase1f-executor-harness.js";
import { personLookupDescriptor } from "../../support/helpers/registered-workflows.js";
import { bindFixtureLogFiles } from "../../support/helpers/storage/captured-logs.js";
import { AuthorityDatabase } from "../../support/helpers/synthetic-database-admission.js";

afterEach(() => { vi.restoreAllMocks(); });

type Harness = Awaited<ReturnType<typeof openAuthorityHarness>>;
type PruneDelete = "timeline_events" | "debug_events";
type LogReaders = ReturnType<typeof openLogReaders>;
type Scene = Readonly<{
  database: Harness["database"];
  clock: Harness["clock"];
  peer: ReturnType<typeof AuthorityDatabase.open>;
  interrupted: RunRecord;
  runId: RunRecord["envelope"]["runId"];
  settledRunId: RunRecord["envelope"]["runId"];
  note: TimelineEventRecord;
  debug: TimelineEventRecord;
  settledNote: TimelineEventRecord;
  settledDebug: TimelineEventRecord;
  logs: () => LogReaders;
  reopen: () => LogReaders;
}>;

const sidecars: { table: PruneDelete; sidecar: string }[] = [
  { table: "timeline_events", sidecar: "sidecar" },
  { table: "debug_events", sidecar: "debug sidecar" },
];

function liveRunPruneDelete(sql: string, table: PruneDelete): boolean {
  return sql.includes("temp.live_runs") && sql.includes(`DELETE FROM ${table}`);
}

function oneShot(table: PruneDelete, action: () => void) {
  let armed = true;
  return {
    fire: (sql: string) => {
      if (!armed || !liveRunPruneDelete(sql, table)) return;
      armed = false;
      action();
    },
    proved: () => { assert.equal(armed, false); },
  };
}

function requeueOnLiveRunDelete(table: PruneDelete, requeue: () => void): () => void {
  const { value: prepare } = Object.getOwnPropertyDescriptors(DatabaseSync.prototype).prepare;
  assert.ok(prepare);
  const shot = oneShot(table, requeue);
  vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql: string) {
    shot.fire(sql);
    return prepare.call(this, sql);
  });
  return shot.proved;
}

function onLiveRunPrune(table: PruneDelete, boundary: () => void): () => void {
  const { value: run } = Object.getOwnPropertyDescriptors(StatementSync.prototype).run;
  assert.ok(run);
  const shot = oneShot(table, boundary);
  vi.spyOn(StatementSync.prototype, "run").mockImplementation(function (this: StatementSync, ...parameters) {
    shot.fire(this.sourceSQL);
    return run.apply(this, parameters);
  });
  return shot.proved;
}

function interruptClaimed(database: Harness["database"], run: RunRecord, now: string): RunRecord {
  const held = runClaim(run);
  assert.ok(held);
  const result = database.authority.runs.transition({
    runId: run.envelope.runId, expectedVersion: run.version, now,
    claim: { workerId: held.workerId, claimGeneration: held.claimGeneration },
    lifecycle: { state: "terminal", outcome: "interrupted", endedAt: now },
  });
  assert.equal(result.state, "applied");
  if (result.state !== "applied") throw new Error("interrupt refused");
  return result.run;
}

function openLogReaders(stateRoot: string, binding: Parameters<typeof openTimelineLogReader>[1]) {
  const timeline = openTimelineLogReader(stateRoot, binding, 500);
  try {
    const dashboard = openDashboardLogReader(stateRoot, binding, 500);
    return { timeline, dashboard, close() {
      timeline.close();
      dashboard.close();
    } };
  } catch (error) {
    timeline.close();
    throw error;
  }
}

function emitQueuedDebugAndNote(
  database: Harness["database"],
  clock: Harness["clock"],
  run: RunRecord,
  identities: Readonly<{ debug: string; note: string }>,
): void {
  const { runId, workflow, attempt, traceId } = run.envelope;
  const appended = createDebugEventWriter({ repository: database.authority.timelineEvents, clock, build: "fixture" }).emit(
    { category: "worker", phase: "failed", correlationId: identities.debug },
    { kind: "run", runId }, workflow);
  assert.equal(appended.state, "queued");
  createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock, pid: 1 }).emitNote({
    workflow, address: { runId, attempt, traceId, spanPath: traceId },
    level: "step", message: identities.note,
  });
}

function claimNext(ports: ReturnType<typeof testWorkerPorts>, workerId: string): RunRecord {
  return requireLifecycleApplied(ports.claimNext({
    commandId: randomUUID(), workflow: personLookupDescriptor.id, workerId,
  }));
}

function pageNote(records: readonly TimelineEventRecord[], message: string): TimelineEventRecord {
  const keptNote = records.find(record =>
    record.payload.kind === "note" && record.payload.note.message === message);
  assert.ok(keptNote);
  assert.equal(keptNote.payload.kind, "note");
  if (keptNote.payload.kind !== "note") throw new Error("note payload missing");
  return keptNote;
}

function pageDebug(records: readonly TimelineEventRecord[], correlationId: string): TimelineEventRecord {
  const keptDebug = records.find(record =>
    record.payload.kind === "debug" && record.payload.event.correlationId === correlationId);
  assert.ok(keptDebug);
  assert.equal(keptDebug.payload.kind, "debug");
  if (keptDebug.payload.kind !== "debug") throw new Error("debug payload missing");
  assert.equal(keptDebug.payload.event.pinned, false);
  return keptDebug;
}

function remaining(records: readonly TimelineEventRecord[], eventId: string): TimelineEventRecord[] {
  return records.filter(record => record.eventId === eventId);
}

function assertExact(records: readonly TimelineEventRecord[], kept: TimelineEventRecord): void {
  assert.deepEqual(records.map(record => record.eventId), [kept.eventId]);
  assert.deepEqual(records.map(record => record.payload), [kept.payload]);
}

function assertSettledPruned(scene: Scene, logs: LogReaders): void {
  assert.deepEqual(remaining(logs.timeline.page({ runId: scene.settledRunId }), scene.settledNote.eventId), []);
  assert.deepEqual(remaining(logs.dashboard.page({ runId: scene.settledRunId }), scene.settledDebug.eventId), []);
}

function assertRequeueFirst(scene: Scene, table: PruneDelete, logs: LogReaders): void {
  assertExact(remaining(logs.dashboard.page({ runId: scene.runId }), scene.debug.eventId), scene.debug);
  const notes = remaining(logs.timeline.page({ runId: scene.runId }), scene.note.eventId);
  if (table === "timeline_events") assertExact(notes, scene.note);
  else assert.deepEqual(notes.map(record => record.eventId), []);
  assertSettledPruned(scene, logs);
}

function assertCleanupFirst(scene: Scene, logs: LogReaders): void {
  assert.deepEqual(remaining(logs.timeline.page({ runId: scene.runId }), scene.note.eventId), []);
  assert.deepEqual(remaining(logs.dashboard.page({ runId: scene.runId }), scene.debug.eventId), []);
  assertSettledPruned(scene, logs);
}

function requeueRecovered(scene: Scene) {
  return testRunService(scene.peer, scene.clock).requeue({
    commandId: randomUUID(), runId: scene.runId, expectedVersion: scene.interrupted.version, cause: "recovery",
  });
}

function pruneExpired(scene: Scene): void {
  scene.database.authority.timelineEvents.pruneLogs({ timelineBefore: "2099-01-01", debugBefore: "2099-01-01" });
}

async function withActivePruneScene(proof: (scene: Scene) => void): Promise<void> {
  const { database, clock, path, stateRoot, profile, dispose } = await openAuthorityHarness();
  const binding = profile.admission.profileBinding;
  let logs: LogReaders | undefined;
  const current = () => {
    assert.ok(logs);
    return logs;
  };
  const reopen = () => {
    logs?.close();
    logs = undefined;
    logs = openLogReaders(stateRoot, binding);
    return logs;
  };
  try {
    using _logs = bindFixtureLogFiles(database, profile);
    using peer = AuthorityDatabase.open({ path, busyTimeoutMs: 250, migrationOwner: "active-prune-peer" }, { clock });
    const ports = testWorkerPorts(database, clock, { path, descriptor: personLookupDescriptor, poolIndex: 1 });
    const { workerId } = testWorkerLifetime(database, personLookupDescriptor.id, 1);
    database.authority.runs.enqueue(RunRecordSchema.parse(personLookupQueuedRun()));
    const claimed = claimNext(ports, workerId);
    const { runId } = claimed.envelope;
    emitQueuedDebugAndNote(database, clock, claimed, { debug: "active-prune-debug", note: "active-prune-note" });
    logs = openLogReaders(stateRoot, binding);
    const note = pageNote(logs.timeline.page({ runId }), "active-prune-note");
    const debug = pageDebug(logs.dashboard.page({ runId }), "active-prune-debug");
    const reopened = reopen();
    assertExact(remaining(reopened.timeline.page({ runId }), note.eventId), note);
    assertExact(remaining(reopened.dashboard.page({ runId }), debug.eventId), debug);
    const interrupted = interruptClaimed(database, claimed, clock.now().toISOString());
    database.authority.runs.enqueue(RunRecordSchema.parse(personLookupQueuedRun({ runId: randomUUID(), itemId: randomUUID() })));
    const settledClaimed = claimNext(ports, workerId);
    const settledRunId = settledClaimed.envelope.runId;
    emitQueuedDebugAndNote(database, clock, settledClaimed, { debug: "settled-prune-debug", note: "settled-prune-note" });
    interruptClaimed(database, settledClaimed, clock.now().toISOString());
    const settledNote = pageNote(reopened.timeline.page({ runId: settledRunId }), "settled-prune-note");
    const settledDebug = pageDebug(reopened.dashboard.page({ runId: settledRunId }), "settled-prune-debug");
    proof({
      database, clock, peer, interrupted, runId, settledRunId, note, debug, settledNote, settledDebug, logs: current, reopen,
    });
  } finally {
    logs?.close();
    vi.restoreAllMocks();
    await dispose();
  }
}

it.each(sidecars)("keeps the exact events of a run requeued before the $sidecar prune reservation", async ({ table }) => {
  await withActivePruneScene(scene => {
    const proved = requeueOnLiveRunDelete(table, () => { assert.equal(requeueRecovered(scene).state, "applied"); });
    pruneExpired(scene);
    proved();
    assert.equal(scene.database.authority.runs.get(scene.runId)?.lifecycle.state, "queued");
    assert.equal(scene.database.authority.runs.get(scene.settledRunId)?.lifecycle.state, "terminal");
    assertRequeueFirst(scene, table, scene.logs());
    assertRequeueFirst(scene, table, scene.reopen());
  });
});

it.each(sidecars)("refuses recovery requeue at the $sidecar prune delete until cleanup commits, then keeps fresh activity", async ({ table }) => {
  await withActivePruneScene(scene => {
    const proved = onLiveRunPrune(table, () => {
      assert.throws(() => requeueRecovered(scene), /database is locked/u);
      assert.equal(scene.peer.authority.runs.get(scene.runId)?.lifecycle.state, "terminal");
    });
    pruneExpired(scene);
    proved();
    assert.equal(scene.database.authority.runs.get(scene.runId)?.lifecycle.state, "terminal");
    assertCleanupFirst(scene, scene.logs());
    assertCleanupFirst(scene, scene.reopen());
    assert.equal(requeueRecovered(scene).state, "applied");
    const requeued = scene.database.authority.runs.get(scene.runId);
    assert.ok(requeued);
    assert.equal(requeued.lifecycle.state, "queued");
    assert.equal(scene.database.authority.runs.get(scene.settledRunId)?.lifecycle.state, "terminal");
    emitQueuedDebugAndNote(scene.database, scene.clock, requeued, { debug: "fresh-prune-debug", note: "fresh-prune-note" });
    const freshNote = pageNote(scene.logs().timeline.page({ runId: scene.runId }), "fresh-prune-note");
    const freshDebug = pageDebug(scene.logs().dashboard.page({ runId: scene.runId }), "fresh-prune-debug");
    pruneExpired(scene);
    const assertFreshKept = (logs: LogReaders) => {
      assertExact(remaining(logs.timeline.page({ runId: scene.runId }), freshNote.eventId), freshNote);
      assertExact(remaining(logs.dashboard.page({ runId: scene.runId }), freshDebug.eventId), freshDebug);
      assertCleanupFirst(scene, logs);
    };
    assertFreshKept(scene.logs());
    assertFreshKept(scene.reopen());
  });
});

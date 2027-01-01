import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { openDashboardLogReader, openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-database-admission.js";
import { foundationFixture, id } from "../../../support/helpers/database-foundation/fixtures.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";

it.each([
  { table: "timeline_events", combined: false },
  { table: "debug_events", combined: false },
  { table: "debug_events", combined: true },
])("keeps the exact events when recovery commits before the $table delete (combined $combined)", async ({ table, combined }) => {
  const f = await foundationFixture();
  try {
    const { db, run, clock, root, path } = f;
    const { runId, workflow, traceId, attempt } = run.envelope;
    assert.ok(run.lifecycle.state === "running");
    const captured = captureLogs(db);
    const repository = db.authority.timelineEvents;
    createNoteTimelineWriter({ repository, clock }).emitNote({
      workflow, address: { runId, traceId, attempt, spanPath: traceId }, level: "step", message: "Synthetic recovery note",
    });
    createDebugEventWriter({ repository, clock, build: "test" }).emit({
      category: "worker", phase: "settled", correlationId: "recovery",
    }, { kind: "run", runId }, workflow);
    captured.unbind();
    const now = clock.now().toISOString();
    const interrupted = db.authority.runs.transition({ runId, expectedVersion: run.version, now,
      claim: { workerId: run.lifecycle.workerId, claimGeneration: run.claimGeneration },
      lifecycle: { state: "terminal", outcome: "interrupted", endedAt: now } });
    assert.ok(interrupted.state === "applied");
    const check = (timelineExpired = false) => {
      const binding = f.profile.admission.profileBinding;
      const timeline = openTimelineLogReader(root, binding, 250);
      try { assert.deepEqual(timeline.page({}), timelineExpired ? [] : [{ ...captured.timeline()[0], cursor: 1 }]); }
      finally { timeline.close(); }
      const debug = openDashboardLogReader(root, binding, 250);
      try { assert.deepEqual(debug.page({}), [{ ...captured.debug()[0], cursor: 1 }]); }
      finally { debug.close(); }
    };
    const logs = openLogDatabases(path, root);
    try {
      logs.reconcile();
      logs.apply(captured.mutations);
      check();
      const prepare = Reflect.get(DatabaseSync.prototype, "prepare");
      let recovered = false;
      using _boundary = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
        if (!recovered && sql.includes(`DELETE FROM ${table} WHERE`)) {
          recovered = true;
          assert.equal(db.authority.runs.requeue({ runId, expectedVersion: interrupted.run.version, cause: "recovery", now }).state, "applied");
        }
        return prepare.call(this, sql);
      });
      const before = "2099-01-01";
      if (combined) logs.apply([{ kind: "prune", timelineBefore: before, debugBefore: before }]);
      else logs.apply([table === "timeline_events" ? { kind: "prune", timelineBefore: before } : { kind: "prune", debugBefore: before }]);
      assert.equal(recovered, true);
      assert.equal(db.authority.runs.get(runId)?.lifecycle.state, "queued");
      check(combined);
    } finally { logs.close(); }
    const reopened = openLogDatabases(path, root);
    try {
      reopened.reconcile();
      check(combined);
    } finally { reopened.close(); }
  } finally { await f.dispose(); }
});

it.each(["timeline_events", "debug_events"])("defers two conflicting %s sweeps, accepts an append and prunes later", async table => {
  const f = await foundationFixture();
  try {
    const { db, clock, root, path } = f;
    const now = clock.now().toISOString();
    const runs = [f.run, f.createRun(id(201)), f.createRun(id(202))];
    const capture = captureLogs(db);
    const repository = db.authority.timelineEvents;
    const notes = createNoteTimelineWriter({ repository, clock });
    const debug = createDebugEventWriter({ repository, clock, build: "test" });
    const emit = (run: typeof f.run) => {
      const { runId, workflow, traceId, attempt } = run.envelope;
      if (table === "timeline_events") notes.emitNote({
        workflow, address: { runId, traceId, attempt, spanPath: traceId }, level: "step", message: "Synthetic retained note",
      });
      else debug.emit({ category: "worker", phase: "settled", correlationId: runId }, { kind: "run", runId }, workflow);
    };
    runs.forEach(emit);
    const owners = runs.map(run => {
      assert.ok(run.lifecycle.state === "running");
      const result = db.authority.runs.transition({ runId: run.envelope.runId, expectedVersion: run.version, now,
        claim: { workerId: run.lifecycle.workerId, claimGeneration: run.claimGeneration },
        lifecycle: { state: "terminal", outcome: "interrupted", endedAt: now } });
      assert.ok(result.state === "applied");
      return result.run;
    });
    const logs = openLogDatabases(path, root);
    try {
      logs.apply(capture.mutations.splice(0));
      const prepare = Reflect.get(DatabaseSync.prototype, "prepare");
      let lookup = false;
      let conflicts = 0;
      using _boundary = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
        if (sql.includes("main.runs") && sql.includes("lifecycle_json") && sql.includes("json_each")) lookup = true;
        if (lookup && sql === "PRAGMA data_version" && conflicts < 2) {
          lookup = false;
          const owner = owners[conflicts++];
          assert.ok(owner);
          assert.equal(db.authority.runs.requeue({ runId: owner.envelope.runId, expectedVersion: owner.version, cause: "recovery", now }).state, "applied");
        }
        return prepare.call(this, sql);
      });
      const prune = () => logs.apply([{ kind: "prune", timelineBefore: "2099-01-01", debugBefore: "2099-01-01" }]);
      const read = () => {
        const open = table === "timeline_events" ? openTimelineLogReader : openDashboardLogReader;
        const reader = open(root, f.profile.admission.profileBinding, 250);
        try { return reader.page({}); } finally { reader.close(); }
      };
      const original = read();
      assert.equal(original.length, 3);
      for (const count of [1, 2]) {
        assert.equal(prune().pruneDeferred, true);
        assert.equal(conflicts, count);
        assert.deepEqual(read(), original);
      }
      assert.equal(capture.mutations.length, 0);
      emit(f.run);
      assert.deepEqual(logs.apply(capture.mutations).results, ["inserted"]);
      const appended = read();
      assert.equal(appended.length, 4);
      assert.equal(prune().pruneDeferred, false);
      assert.deepEqual(read(), appended.filter(row => row.scope.kind !== "run" || row.scope.runId !== id(202)));
      assert.equal(read().length, 3);
    } finally {
      capture.unbind();
      logs.close();
    }
  } finally { await f.dispose(); }
});

function mixedOwnerLogs(f: Awaited<ReturnType<typeof foundationFixture>>) {
  const { db, clock, root, run } = f;
  const control = f.createRun(id(203));
  const now = clock.now().toISOString();
  const repository = db.authority.timelineEvents;
  const notes = createNoteTimelineWriter({ repository, clock });
  const debug = createDebugEventWriter({ repository, clock, build: "test" });
  const captured = captureLogs(db);
  const emit = (owner: typeof run, label: string) => {
    const { workflow, runId, traceId, attempt } = owner.envelope;
    notes.emitNote({ workflow, address: { runId, traceId, attempt, spanPath: traceId }, level: "step", message: label });
    debug.emit({ category: "worker", phase: "settled", correlationId: label, pinned: false }, { kind: "run", runId }, workflow);
  };
  const interrupt = (owner: typeof run) => {
    assert.ok(owner.lifecycle.state === "running");
    const result = db.authority.runs.transition({ runId: owner.envelope.runId, expectedVersion: owner.version, now,
      claim: { workerId: owner.lifecycle.workerId, claimGeneration: owner.claimGeneration },
      lifecycle: { state: "terminal", outcome: "interrupted", endedAt: now } });
    assert.ok(result.state === "applied");
    return result.run;
  };
  const check = (expected: "original" | "requeued" | "empty" | "fresh", timelineExpired = false) => {
    const rows = (records: ReturnType<typeof captured.timeline>) => {
      if (expected === "empty") return [];
      const stored = records.map((row, index) => ({ ...row, cursor: index + 1 }));
      if (expected === "requeued") return stored.slice(0, 1);
      return expected === "original" ? stored : stored.slice(2);
    };
    const binding = f.profile.admission.profileBinding;
    const timeline = openTimelineLogReader(root, binding, 250);
    try { assert.deepEqual(timeline.page({}), timelineExpired ? [] : rows(captured.timeline())); }
    finally { timeline.close(); }
    const dashboard = openDashboardLogReader(root, binding, 250);
    try { assert.deepEqual(dashboard.page({}), rows(captured.debug())); }
    finally { dashboard.close(); }
  };
  const seed = (logs: ReturnType<typeof openLogDatabases>) => {
    emit(run, "original-note");
    emit(control, "settled-control");
    const interrupted = interrupt(run);
    interrupt(control);
    assert.deepEqual(logs.apply(captured.mutations).results, ["inserted", "inserted", "inserted", "inserted"]);
    check("original");
    return interrupted;
  };
  return { captured, control, emit, check, seed };
}

it.each([
  { stream: "timeline", retained: "note and debug event" },
  { stream: "debug", retained: "debug event" },
])("keeps only the recovered $retained when a peer requeues before combined $stream cleanup", async ({ stream }) => {
  const f = await foundationFixture();
  try {
    const { db, clock, path, root } = f;
    using peer = AuthorityDatabase.open({ path, busyTimeoutMs: 250, migrationOwner: "prune-peer" }, { clock });
    const { captured, control, check, seed } = mixedOwnerLogs(f);
    const logs = openLogDatabases(path, root);
    try {
      logs.reconcile();
      const interrupted = seed(logs);
      const runId = interrupted.envelope.runId;
      for (const [index, owner, label] of [[0, runId, "original-note"], [1, control.envelope.runId, "settled-control"]] as const) {
        const note = captured.timeline()[index];
        const diagnostic = captured.debug()[index];
        assert.ok(note?.scope.kind === "run" && note.scope.runId === owner);
        assert.ok(diagnostic?.scope.kind === "run" && diagnostic.scope.runId === owner);
        assert.ok(note.payload.kind === "note" && note.payload.note.message === label);
        assert.ok(diagnostic.payload.kind === "debug" && diagnostic.payload.event.correlationId === label);
        assert.equal(diagnostic.payload.event.pinned, false);
      }
      const prepare = Reflect.get(DatabaseSync.prototype, "prepare");
      let recovered = false;
      using _boundary = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
        if (!recovered && sql.includes(`DELETE FROM ${stream}_events WHERE`)) {
          recovered = true;
          const result = testRunService(peer, clock).requeue({
            commandId: id(204), runId, expectedVersion: interrupted.version, cause: "recovery",
          });
          assert.equal(result.state, "applied");
        }
        return prepare.call(this, sql);
      });
      const result = logs.apply([{ kind: "prune", timelineBefore: "2099-01-01", debugBefore: "2099-01-01" }]);
      assert.equal(result.pruneDeferred, false);
      assert.equal(recovered, true);
      assert.equal(db.authority.runs.get(runId)?.lifecycle.state, "queued");
      assert.equal(db.authority.runs.get(control.envelope.runId)?.lifecycle.state, "terminal");
      check("requeued", stream === "debug");
    } finally {
      captured.unbind();
      logs.close();
    }
    const reopened = openLogDatabases(path, root);
    try {
      reopened.reconcile();
      check("requeued", stream === "debug");
    } finally { reopened.close(); }
  } finally { await f.dispose(); }
});

it("keeps only fresh note and debug identities after cleanup, recovery, pruning and reopen", async () => {
  const f = await foundationFixture();
  try {
    const { db, clock, root, path, run } = f;
    const now = clock.now().toISOString();
    const { captured, control, emit, check, seed } = mixedOwnerLogs(f);
    const logs = openLogDatabases(path, root);
    try {
      logs.reconcile();
      const prune = () => logs.apply([{ kind: "prune", timelineBefore: "2099-01-01", debugBefore: "2099-01-01" }]);
      const interrupted = seed(logs);
      assert.equal(prune().pruneDeferred, false);
      check("empty");
      const runId = run.envelope.runId;
      const recovered = db.authority.runs.requeue({ runId, expectedVersion: interrupted.version, cause: "recovery", now });
      assert.ok(recovered.state === "applied");
      assert.equal(recovered.run.lifecycle.state, "queued");
      assert.equal(db.authority.runs.get(control.envelope.runId)?.lifecycle.state, "terminal");
      const priorCount = captured.mutations.length;
      emit(recovered.run, "fresh-recovery");
      assert.deepEqual(logs.apply(captured.mutations.slice(priorCount)).results, ["inserted", "inserted"]);
      const note = captured.timeline()[2];
      const diagnostic = captured.debug()[2];
      assert.ok(note?.payload.kind === "note" && note.payload.note.message === "fresh-recovery");
      assert.ok(diagnostic?.payload.kind === "debug" && diagnostic.payload.event.correlationId === "fresh-recovery");
      assert.equal(diagnostic.payload.event.pinned, false);
      assert.equal(new Set([...captured.timeline(), ...captured.debug()].map(row => row.eventId)).size, 6);
      check("fresh");
      assert.equal(prune().pruneDeferred, false);
      check("fresh");
    } finally {
      captured.unbind();
      logs.close();
    }
    const reopened = openLogDatabases(path, root);
    try {
      reopened.reconcile();
      check("fresh");
    } finally { reopened.close(); }
  } finally { await f.dispose(); }
});

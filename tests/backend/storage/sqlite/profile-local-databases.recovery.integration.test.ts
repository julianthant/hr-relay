import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { openDashboardLogReader, openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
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

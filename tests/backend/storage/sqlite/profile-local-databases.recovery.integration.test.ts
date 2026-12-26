import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { openDashboardLogReader, openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { foundationFixture } from "../../../support/helpers/database-foundation/fixtures.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";

it.each(["timeline_events", "debug_events"])("keeps the exact events when recovery commits before the %s delete", async table => {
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
    const check = () => {
      const binding = f.profile.admission.profileBinding;
      const timeline = openTimelineLogReader(root, binding, 250);
      try { assert.deepEqual(timeline.page({}), [{ ...captured.timeline()[0], cursor: 1 }]); }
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
      const prepare = DatabaseSync.prototype.prepare;
      let recovered = false;
      using _boundary = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
        if (!recovered && sql.includes(`DELETE FROM ${table} WHERE`)) {
          recovered = true;
          assert.equal(db.authority.runs.requeue({ runId, expectedVersion: interrupted.run.version, cause: "recovery", now }).state, "applied");
        }
        return prepare.call(this, sql);
      });
      const before = "2099-01-01";
      logs.apply([table === "timeline_events" ? { kind: "prune", timelineBefore: before } : { kind: "prune", debugBefore: before }]);
      assert.equal(recovered, true);
      assert.equal(db.authority.runs.get(runId)?.lifecycle.state, "queued");
      check();
    } finally { logs.close(); }
    const reopened = openLogDatabases(path, root);
    try {
      reopened.reconcile();
      check();
    } finally { reopened.close(); }
  } finally { await f.dispose(); }
});

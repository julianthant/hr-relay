import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { ocrChildRetryAvailable } from "../../../../src/backend/runs/lifecycle/ocr-review-authority.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { openDashboardLogReader, openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { runClaim } from "../../../../src/models/run/record.js";
import { createOcrReviewWorld } from "../../../support/helpers/backend/ocr-review-world.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";

const world = createOcrReviewWorld();
afterEach(world.cleanup);

it.each(["timeline", "debug"])("retains the original %s event of a completed OCR parent when a signer retry queues it before prune commits", async stream => {
  const f = await world.fixture({ record: true, release: false, pageCount: 2,
    signerLookup: { firstNames: ["Avery", "Morgan"], failOnce: "Morgan" } });
  const { database, clock, path, admission, canonical } = f;
  const { stateRoot, profileBinding } = admission;
  const { runId, workflow, traceId, attempt } = f.run.envelope;
  const { runs, ocrReviews, timelineEvents: repository } = database.authority;
  const parent = runs.get(runId);
  assert.ok(parent?.lifecycle.state === "terminal" && parent.lifecycle.outcome === "done");
  assert.ok(parent.completion?.kind === "done" && parent.claimGeneration > 0);
  assert.equal(parent.completion.claim.claimGeneration, parent.claimGeneration);
  assert.equal(runClaim(parent), undefined);
  const checkpoint = database.authority.runCheckpoints.listByAttempt("ocr", parent.envelope.itemId, "read-result", attempt).at(-1);
  assert.equal(checkpoint?.claimGeneration, parent.claimGeneration);
  const review = ocrReviews.latest(runId);
  assert.ok(review);
  assert.deepEqual(review.seed.identities.map(identity => identity.outcome.state), ["done", "failed"]);
  const signer = review.seed.identities[1];
  assert.ok(signer);
  const failed = runs.get(signer.outcome.runId);
  assert.ok(failed?.lifecycle.state === "terminal" && failed.lifecycle.outcome === "failed");
  assert.equal(failed.envelope.workflow, "i9-lookup");
  assert.equal(failed.envelope.parent?.runId, runId);
  assert.equal(ocrChildRetryAvailable(database.authority, canonical.lifecycle, failed, f.resolve), true);
  const children = runs.listChildren(runId);
  const failedId = failed.envelope.runId;
  assert.equal(children.some(child => child.envelope.retryOf === failedId), false);

  using observer = AuthorityDatabase.open(admission, {
    path, busyTimeoutMs: 250, migrationOwner: "retry-observer", openMode: "storage-doctor-read-only-no-migrate",
  }, { clock });
  const observed = observer.authority.runs;
  assert.deepEqual(observed.get(runId), parent);
  const captured = captureLogs(database);
  try {
    createNoteTimelineWriter({ repository, clock }).emitNote({
      workflow, address: { runId, traceId, attempt, spanPath: traceId }, level: "step", message: "Synthetic signer review",
    });
    createDebugEventWriter({ repository, clock, build: "test" }).emit({
      category: "worker", phase: "settled", correlationId: "signer-review",
    }, { kind: "run", runId }, workflow);
  } finally { captured.unbind(); }
  const [note] = captured.timeline();
  const [debug] = captured.debug();
  assert.ok(note?.payload.kind === "note" && note.payload.note.confirmedAction === undefined);
  assert.ok(debug?.payload.kind === "debug" && !debug.payload.event.pinned);
  const before = "2099-01-01";
  for (const record of [note, debug]) {
    assert.deepEqual(record.scope, { kind: "run", runId });
    assert.ok(record.retentionDate < before);
  }
  const original = { timeline: [{ ...note, cursor: 1 }], debug: [{ ...debug, cursor: 1 }] };
  const read = (open: typeof openTimelineLogReader | typeof openDashboardLogReader) => {
    const reader = open(stateRoot, profileBinding, 250);
    try { return reader.page({ runId, through: 1 }); }
    finally { reader.close(); }
  };
  const snapshot = () => ({ timeline: read(openTimelineLogReader), debug: read(openDashboardLogReader) });
  const logs = openLogDatabases(path, stateRoot);
  let immediate: ReturnType<typeof snapshot>;
  try {
    logs.reconcile();
    assert.deepEqual(logs.apply(captured.mutations).results, ["inserted", "inserted"]);
    assert.deepEqual(snapshot(), original);
    const version = logs.stateVersion();
    const table = stream === "timeline" ? "timeline_events" : "debug_events";
    const eventId = stream === "timeline" ? note.eventId : debug.eventId;
    const prepare = Reflect.get(DatabaseSync.prototype, "prepare");
    const exec = Reflect.get(DatabaseSync.prototype, "exec");
    let target: DatabaseSync | undefined;
    let validations = 0;
    let commits = 0;
    using _prepare = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
      if (sql.includes(`DELETE FROM ${table} WHERE`)) {
        target = this;
        const eligible = stream === "timeline"
          ? "retention_class='ordinary' AND cursor > (SELECT history_through FROM log_position WHERE id=1)"
          : "pinned=0";
        const row = this.prepare(`SELECT id FROM ${table} WHERE id=? AND run_id=? AND retention_date<? AND ${eligible}`).get(eventId, runId, before);
        assert.equal(row?.id, eventId);
      }
      if (target && sql === "PRAGMA data_version") validations++;
      return prepare.call(this, sql);
    });
    using _commit = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
      if (this !== target || sql !== "COMMIT") return exec.call(this, sql);
      target = undefined;
      assert.equal(validations, 2);
      assert.equal(this.isTransaction, true);
      assert.equal(this.prepare(`SELECT id FROM ${table} WHERE id=?`).get(eventId), undefined);
      assert.deepEqual(observed.get(runId), parent);
      const applied = canonical.kernel.execute({
        commandId: randomUUID(), family: "run", type: "retry", source: "run-detail", requestedBy: "local-operator",
        requestedAt: clock.now().toISOString(), target: { runId: failedId, expectedVersion: failed.version },
      });
      assert.ok(applied.state === "applied");
      assert.notEqual(logs.stateVersion(), version);
      const queued = observed.get(runId);
      assert.ok(queued);
      assert.deepEqual(queued.envelope, parent.envelope);
      assert.deepEqual(queued.lifecycle, { state: "queued" });
      assert.equal(queued.version, parent.version + 1);
      assert.equal(queued.claimGeneration, parent.claimGeneration);
      assert.equal(runClaim(queued), undefined);
      assert.equal(queued.delegationRefresh?.phase, "waiting");
      assert.equal(queued.delegationRefresh?.nodeId, "lookup-signers");
      const current = observed.listChildren(runId);
      assert.equal(current.length, children.length + 1);
      const replacements = current.filter(child => child.envelope.retryOf === failedId);
      assert.equal(replacements.length, 1);
      const [replacement] = replacements;
      assert.ok(replacement);
      assert.notEqual(replacement.envelope.runId, failedId);
      assert.deepEqual(replacement.envelope.parent, failed.envelope.parent);
      assert.equal(replacement.envelope.workflow, "i9-lookup");
      assert.equal(replacement.envelope.attempt, failed.envelope.attempt + 1);
      assert.equal(replacement.lifecycle.state, "queued");
      assert.equal(replacement.claimGeneration, 0);
      assert.deepEqual(new Set(applied.affectedTargets.map(item => item.family === "run" ? item.runId : "other")),
        new Set([runId, failedId, replacement.envelope.runId]));
      assert.deepEqual(snapshot(), original);
      assert.equal(this.isTransaction, true);
      exec.call(this, sql);
      assert.equal(this.isTransaction, false);
      commits++;
    });
    logs.apply([stream === "timeline" ? { kind: "prune", timelineBefore: before } : { kind: "prune", debugBefore: before }]);
    assert.equal(commits, 1);
    assert.equal(observed.get(runId)?.lifecycle.state, "queued");
    immediate = snapshot();
  } finally { logs.close(); }
  const reopened = openLogDatabases(path, stateRoot);
  try {
    reopened.reconcile(true);
    assert.equal(observed.get(runId)?.lifecycle.state, "queued");
    assert.deepEqual({ immediate, reopened: snapshot() }, { immediate: original, reopened: original });
  } finally { reopened.close(); }
});

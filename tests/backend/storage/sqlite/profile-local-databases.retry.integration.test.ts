import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { ocrChildRetryAvailable } from "../../../../src/backend/runs/lifecycle/ocr-review-authority.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { existingDatabaseLocation } from "../../../../src/backend/storage/sqlite/authority-connection.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { inTransaction } from "../../../../src/backend/storage/sqlite/log-database-reconcile.js";
import { openDashboardLogReader, openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { runClaim } from "../../../../src/models/run/record.js";
import { createOcrReviewWorld } from "../../../support/helpers/backend/ocr-review-world.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";

const world = createOcrReviewWorld();
afterEach(world.cleanup);

const streams = ["timeline", "debug"] as const;

it.each(streams)("rolls back the %s prune when a signer retry queues the completed OCR parent before reservation", async stream => {
  await pruneParent(stream, "retry");
});

it.each(streams)("excludes a competing state writer through the %s prune commit for a terminal OCR parent", async stream => {
  await pruneParent(stream, "terminal");
});

it("defers a busy prune but propagates contention for a mixed batch", async () => {
  await pruneParent("timeline", "busy");
});

it("releases the reservation on debug commit failure and preserves the timeline commit", async () => {
  await pruneParent("debug", "failure");
});

it("rejects a foreign locked profile and reports release failure after a durable timeline prune", async () => {
  await pruneParent("timeline", "release");
});

function probeWriter(writer: DatabaseSync, expected: "available" | "busy", work?: () => void) {
  const rollback = new Error("release-probe");
  let acquired = false;
  assert.throws(() => inTransaction(writer, "BEGIN IMMEDIATE", () => {
    acquired = true;
    assert.equal(writer.isTransaction, true);
    work?.();
    throw rollback;
  }), expected === "available" ? (error: unknown) => error === rollback : { errcode: 5 });
  assert.equal(acquired, expected === "available");
  assert.equal(writer.isTransaction, false);
}

async function completedParent() {
  const f = await world.fixture({ record: true, release: false, pageCount: 2,
    signerLookup: { firstNames: ["Avery", "Morgan"], failOnce: "Morgan" } });
  const { database } = f;
  const { runId, attempt } = f.run.envelope;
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
  assert.equal(ocrChildRetryAvailable(database.authority, f.canonical.lifecycle, failed, f.resolve), true);
  const children = runs.listChildren(runId);
  const failedId = failed.envelope.runId;
  assert.equal(children.some(child => child.envelope.retryOf === failedId), false);

  return { f, parent, failed, children, repository };
}

async function pruneParent(stream: typeof streams[number], scenario: "retry" | "terminal" | "busy" | "failure" | "release") {
  const { f, parent, failed, children, repository } = await completedParent();
  const { database, clock, path, admission, canonical } = f;
  const { stateRoot, profileBinding } = admission;
  const { runId, workflow, traceId, attempt } = f.run.envelope;
  const failedId = failed.envelope.runId;
  const openObserver = () => AuthorityDatabase.open(admission, {
    path, busyTimeoutMs: 250, migrationOwner: "retry-observer", openMode: "storage-doctor-read-only-no-migrate",
  }, { clock });
  using observer = openObserver();
  const observed = observer.authority.runs;
  let expectedParent = parent;
  let expectedChildren = children;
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
  const timelinePruned = { ...original, timeline: [] };
  const expectedLogs = { retry: original, busy: original, terminal: { ...original, [stream]: [] }, failure: timelinePruned, release: timelinePruned }[scenario];
  const check = (reader: typeof observed) => {
    assert.deepEqual(reader.get(runId), expectedParent);
    assert.deepEqual(reader.listChildren(runId), expectedChildren);
    assert.deepEqual(snapshot(), expectedLogs);
  };
  try {
    logs.reconcile();
    assert.deepEqual(logs.apply(captured.mutations).results, ["inserted", "inserted"]);
    assert.deepEqual(snapshot(), original);
    const table = stream === "timeline" ? "timeline_events" : "debug_events";
    const eventId = stream === "timeline" ? note.eventId : debug.eventId;
    const prepare = Reflect.get(DatabaseSync.prototype, "prepare");
    const exec = Reflect.get(DatabaseSync.prototype, "exec");
    let state: DatabaseSync | undefined;
    let target: DatabaseSync | undefined;
    let reserved: DatabaseSync | undefined;
    let validations = 0;
    let retries = 0;
    let commits = 0;
    let rollbacks = 0;
    using writer = new DatabaseSync(existingDatabaseLocation(path), { timeout: 0 });
    const checkDeletion = (db: DatabaseSync) => {
      assert.equal(db.isTransaction, true);
      assert.equal(db.prepare(`SELECT id FROM ${table} WHERE id=?`).get(eventId), undefined);
      assert.deepEqual(observed.get(runId), parent);
      assert.deepEqual(observed.listChildren(runId), children);
      assert.deepEqual(snapshot(), original);
    };
    const retry = (): void => {
      retries++;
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
      expectedParent = queued;
      expectedChildren = current;
    };
    const observePrepare = (receiver: DatabaseSync, sql: string) => {
      if (sql.includes(`DELETE FROM ${table} WHERE`)) {
        target = receiver;
        const eligible = stream === "timeline"
          ? "retention_class='ordinary' AND cursor > (SELECT history_through FROM log_position WHERE id=1)"
          : "pinned=0";
        const row = receiver.prepare(`SELECT id FROM ${table} WHERE id=? AND run_id=? AND retention_date<? AND ${eligible}`).get(eventId, runId, before);
        assert.equal(row?.id, eventId);
      }
      const statement = prepare.call(receiver, sql);
      if (scenario === "release" && sql.includes("installation_id,profile_id FROM database_states") && receiver.isTransaction) {
        if (!reserved) vi.spyOn(statement, "get").mockReturnValueOnce({ installation_id: profileBinding.installationId, profile_id: randomUUID() });
        reserved = receiver;
      }
      if (scenario !== "retry" || sql !== "PRAGMA data_version") return statement;
      state ??= receiver;
      if (target && receiver === state && ++validations === 2) {
        const db = target;
        const read = statement.get.bind(statement);
        const validation = vi.spyOn(statement, "get").mockImplementationOnce(() => {
          validation.mockRestore();
          const row = read();
          assert.equal(row?.data_version, version);
          checkDeletion(db);
          retry();
          assert.equal(db.isTransaction, true);
          return row;
        });
      }
      return statement;
    };
    using _prepare = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function (this: DatabaseSync, sql) {
      return observePrepare(this, sql);
    });
    const version = logs.stateVersion();
    const commitFailure = Object.assign(new Error("synthetic-commit-busy"), { errcode: 5 });
    using _finish = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
      if (this === reserved && sql === "COMMIT") throw commitFailure;
      if (this !== target || (sql !== "COMMIT" && sql !== "ROLLBACK")) return exec.call(this, sql);
      assert.equal(this.isTransaction, true);
      if (scenario === "terminal" && sql === "COMMIT") {
        checkDeletion(this);
        probeWriter(writer, "busy");
      }
      if (scenario === "failure" && sql === "COMMIT") {
        probeWriter(writer, "busy");
        throw commitFailure;
      }
      exec.call(this, sql);
      if (scenario === "terminal" && sql === "COMMIT") probeWriter(writer, "busy");
      assert.equal(this.isTransaction, false);
      if (sql === "COMMIT") commits++;
      else rollbacks++;
    });
    probeWriter(writer, "available");
    if (scenario === "busy") {
      const prune = { kind: "prune", timelineBefore: before } as const;
      probeWriter(writer, "available", () => {
        assert.equal(logs.apply([prune]).pruneDeferred, true);
        assert.deepEqual(snapshot(), original);
        assert.throws(() => logs.apply([...captured.mutations, prune]), { errcode: 5 });
      });
      assert.deepEqual({ commits, rollbacks }, { commits: 0, rollbacks: 2 });
    } else if (scenario === "release") {
      const prune = () => logs.apply([{ kind: "prune", timelineBefore: before }]);
      assert.throws(prune, /log-prune-authority-mismatch/u);
      probeWriter(writer, "available");
      assert.deepEqual(snapshot(), original);
      assert.throws(prune, (error: unknown) => error === commitFailure);
      assert.deepEqual({ commits, rollbacks }, { commits: 1, rollbacks: 1 });
    } else if (scenario === "failure") {
      assert.throws(() => logs.apply([{ kind: "prune", timelineBefore: before, debugBefore: before }]), (error: unknown) => error === commitFailure);
      assert.deepEqual({ commits, rollbacks }, { commits: 0, rollbacks: 1 });
    } else {
      const result = logs.apply([stream === "timeline" ? { kind: "prune", timelineBefore: before } : { kind: "prune", debugBefore: before }]);
      assert.deepEqual({ retries, commits, rollbacks }, scenario === "retry"
        ? { retries: 1, commits: 0, rollbacks: 1 }
        : { retries: 0, commits: 1, rollbacks: 0 });
      assert.equal(result.pruneDeferred, scenario === "retry");
    }
    probeWriter(writer, "available");
    check(observed);
  } finally { logs.close(); }
  const reopened = openLogDatabases(path, stateRoot);
  try {
    reopened.reconcile(true);
    using fresh = openObserver();
    check(fresh.authority.runs);
  } finally { reopened.close(); }
}

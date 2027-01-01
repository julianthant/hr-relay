import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { countUcsdLoginRows, openLogDatabases } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { timelineEventColumns } from "../../../../src/backend/storage/sqlite/timeline-repository.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { ATOMIC_WRITE_COMMIT, UUID_5, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { retainedLogRecords } from "../../../support/fixtures/storage/retained-log-records.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { openConfirmedRetentionDatabase } from "../../../support/helpers/storage/confirmed-retention-fixtures.js";
import { currentAtomicWriteFixture } from "../../../support/helpers/timeline-write-fixture.js";

it("counts UCSD login rows through a read-only database and preserves missing or unreadable states", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "profile-login-count-")));
  const path = join(root, "Login Data");
  try {
    assert.equal(countUcsdLoginRows(path), "absent");
    assert.equal(countUcsdLoginRows(root), "unreadable");
    const database = new DatabaseSync(path);
    try {
      database.exec("CREATE TABLE logins (origin_url TEXT, username_value TEXT)");
      const insert = database.prepare("INSERT INTO logins VALUES (?, ?)");
      insert.run("https://fixture-sqlite.ucsd.edu/", "alex@fixture-mail.example.org");
      insert.run("https://fixture-mail.example.org/", "alex@ucsd.edu");
      insert.run("https://fixture-mail.example.org/", "alex@fixture-mail.example.org");
    } finally { database.close(); }
    const before = readFileSync(path);
    assert.equal(countUcsdLoginRows(path), 2);
    assert.deepEqual(readFileSync(path), before);
    const update = new DatabaseSync(path);
    try { update.exec("DELETE FROM logins"); } finally { update.close(); }
    assert.equal(countUcsdLoginRows(path), 0);
    const missingColumn = new DatabaseSync(path);
    try { missingColumn.exec("DROP TABLE logins; CREATE TABLE logins (other TEXT)"); } finally { missingColumn.close(); }
    assert.equal(countUcsdLoginRows(path), "unreadable");
    writeFileSync(path, "not a database");
    assert.equal(countUcsdLoginRows(path), "unreadable");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it("replays all fifteen retained evidence kinds in order, skips expired rows and confirmations, then purges the deleted run", () =>
  verifyRetainedReplay("service"));

it("excludes all fifteen retained evidence kinds when only a tombstone marks the run deleted", () =>
  verifyRetainedReplay("tombstone"));

async function verifyRetainedReplay(deletion: "service" | "tombstone") {
  const profile = await createBoundProfileFixture();
  const ts = "2026-09-08T12:00:00.000Z";
  try {
    const fixture = openConfirmedRetentionDatabase({ path: profile.path, ts,
      commit: currentAtomicWriteFixture(ATOMIC_WRITE_COMMIT), intent: WRITE_INTENT_ATTEMPTING, attempt: WRITE_ATTEMPT });
    using database = fixture.database;
    const { run } = fixture;
    const confirmation = database.authority.timelineEvents.page({ limit: 100 }).find(row => row.payload.kind === "operation-confirmed");
    assert.ok(confirmation);
    const { runId } = run.envelope;
    using state = new DatabaseSync(profile.path);
    const ids = retainedLogRecords(run, confirmation).map(record => {
      const columns = timelineEventColumns(record);
      state.prepare(`INSERT INTO run_evidence(${Object.keys(columns).join(",")}) VALUES(${Object.keys(columns).map(() => "?").join(",")})`)
        .run(...Object.values(columns));
      return record.eventId;
    });
    const expiredId = ids.pop();
    assert.ok(expiredId);
    assert.equal(ids.length, 15);
    const logs = openLogDatabases(profile.path, profile.stateRoot);
    try {
      using timeline = new DatabaseSync(join(profile.stateRoot, "timeline.db"));
      timeline.prepare("INSERT INTO expired_run_evidence(id,run_id) VALUES(?,?)").run(expiredId, runId);
      const replayedIds = () => timeline.prepare("SELECT id FROM timeline_events WHERE run_id=? ORDER BY cursor").all(runId).map(row => row.id);
      logs.reconcile(true);
      const replayed = replayedIds();
      assert.deepEqual(replayed.filter(id => typeof id === "string" && ids.includes(id)), ids);
      assert.equal(replayed.includes(expiredId), false);
      assert.equal(replayed.includes(confirmation.eventId), false);

      const assertEligibleSource = () => {
        const source = state.prepare("SELECT id FROM run_evidence WHERE run_id=? AND kind <> 'operation-confirmed' ORDER BY cursor").all(runId);
        assert.deepEqual(source.map(row => row.id).filter(id => typeof id === "string" && ids.includes(id)), ids);
        const expired = timeline.prepare("SELECT id FROM expired_run_evidence").all().map(row => row.id);
        assert.deepEqual(expired.filter(id => typeof id === "string" && ids.includes(id)), []);
      };
      if (deletion === "service") {
        const service = testRunService(database, manualClock(new Date(ts)));
        assert.equal(service.delete({ commandId: UUID_5, runId, expectedVersion: run.version }).state, "deleted");
      } else {
        const { workflow, itemId, attempt, traceId } = run.envelope;
        database.authority.commands.insert({ commandId: UUID_5, requestedAt: ts, requestedBy: "local-operator", source: "queue",
          family: "run", type: "delete", target: { runId, expectedVersion: run.version } });
        const receipt = { runId, workflow, itemId, attempt, runNumber: run.runNumber ?? null, traceId, ordinalSource: "tombstone",
          origin: "queue", commandId: UUID_5, deletedAt: ts, tallyVersion: 3, removed: [] };
        state.prepare(`INSERT INTO deleted_runs(run_id,workflow,item_id,attempt,run_number,trace_id,command_id,deleted_at,cleanup_state,receipt_json,files_json)
          VALUES(?,?,?,?,?,?,?,?,'pending',?,'[]')`).run(runId, workflow, itemId, attempt, receipt.runNumber, traceId, UUID_5, ts, JSON.stringify(receipt));
        assertEligibleSource();
      }
      assert.ok(database.authority.deletedRuns.get(runId));
      assert.deepEqual(replayedIds(), replayed);
      logs.reconcile(true);
      assert.deepEqual(replayedIds(), []);
      if (deletion === "tombstone") assertEligibleSource();
    } finally { logs.close(); }
  } finally { await profile.close(); }
}

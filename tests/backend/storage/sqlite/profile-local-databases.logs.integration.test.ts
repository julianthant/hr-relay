import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { MirrorLogRecordSchema, type LogMutation } from "../../../../src/backend/storage/events/log-mutations.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { openDashboardLogReader, openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { createTimelineRepository } from "../../../../src/backend/storage/sqlite/timeline-repository.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { RunIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { openAuthorityHarness } from "../../../support/helpers/phase1f-executor-harness.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { storageRecoveryFixture } from "../../../support/helpers/integration/storage-recovery-fixture.js";
import { openConfirmedRetentionDatabase } from "../../../support/helpers/storage/confirmed-retention-fixtures.js";
import { currentAtomicWriteFixture } from "../../../support/helpers/timeline-write-fixture.js";
import { ATOMIC_WRITE_COMMIT, UUID_7, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";

it("opens a fresh state database without either log table or its schema objects", async () => {
  const { path, dispose } = await openAuthorityHarness();
  try {
    using state = new DatabaseSync(path, { readOnly: true });
    assert.deepEqual(state.prepare(`SELECT type, name FROM sqlite_schema
      WHERE tbl_name IN ('timeline_events','debug_events') ORDER BY type, name`).all(), []);
  } finally { await dispose(); }
});

async function stoppedMirroredLogs() {
  const fixture = await storageRecoveryFixture(7);
  try {
    {
      using state = new DatabaseSync(fixture.path);
      for (const migration of SQLITE_MIGRATIONS) {
        if (migration.version > 7 && migration.version <= 54) {
          for (const statement of migration.statements) state.exec(statement);
        }
      }
      state.exec("UPDATE database_states SET schema_version=54; PRAGMA user_version=54");
      const repository = createTimelineRepository({ database: state, read: work => work(),
        mutate: work => work().result, assertOwner: () => {} });
      createNoteTimelineWriter({ repository, clock: fixture.clock }).emitNote({
        workflow: "person-lookup", address: { workerId: "person-lookup-worker-1", spanPath: "worker" },
        level: "step", message: "Retained before the log cutover",
      });
      createDebugEventWriter({ repository, clock: fixture.clock, build: "test" }).emit({
        category: "worker", phase: "settled", correlationId: "log-cutover",
      });
    }
    const logs = openLogDatabases(fixture.path, fixture.root);
    try { logs.reconcile(); }
    finally { logs.close(); }
    return fixture;
  } catch (error) {
    await fixture.dispose();
    throw error;
  }
}

it("removes both predecessor log tables after verifying the copied rows", async () => {
  const fixture = await stoppedMirroredLogs();
  try {
    const report = await fixture.run();
    assert.equal(report.state, "upgraded");
    assert.equal(report.fromSchemaVersion, 54);
    using state = new DatabaseSync(fixture.path, { readOnly: true });
    assert.deepEqual(state.prepare(`SELECT name FROM sqlite_schema
      WHERE tbl_name IN ('timeline_events','debug_events')`).all(), []);
    using timeline = new DatabaseSync(join(fixture.root, "timeline.db"), { readOnly: true });
    using dashboard = new DatabaseSync(join(fixture.root, "dashboard.db"), { readOnly: true });
    assert.equal(timeline.prepare("SELECT count(*) AS n FROM timeline_notes_fts WHERE timeline_notes_fts MATCH 'cutover'").get()?.n, 1);
    assert.equal(dashboard.prepare("SELECT count(*) AS n FROM debug_events").get()?.n, 1);
  } finally { await fixture.dispose(); }
});

it.each(["missing timeline row", "diverged debug row"])("refuses the stopped upgrade on a %s and leaves both state tables in place", async mismatch => {
  const fixture = await stoppedMirroredLogs();
  try {
    if (mismatch === "missing timeline row") {
      using timeline = new DatabaseSync(join(fixture.root, "timeline.db"));
      timeline.exec("DELETE FROM timeline_events");
    } else {
      using dashboard = new DatabaseSync(join(fixture.root, "dashboard.db"));
      dashboard.exec(`UPDATE debug_events SET payload_json=json_set(payload_json,'$.payload.event.correlationId','different-event')`);
    }
    await assert.rejects(fixture.run(), /log-database.*mismatch/u);
    using state = new DatabaseSync(fixture.path, { readOnly: true });
    assert.equal(state.prepare("PRAGMA user_version").get()?.user_version, 54);
    assert.equal(state.prepare("SELECT count(*) AS n FROM timeline_events").get()?.n, 1);
    assert.equal(state.prepare("SELECT count(*) AS n FROM debug_events").get()?.n, 1);
  } finally { await fixture.dispose(); }
});

it("opens independently versioned log files and copies the retained log rows with their state cursors", async () => {
  const { database, clock, path, stateRoot, dispose } = await openAuthorityHarness();
  try {
    const repository = database.authority.timelineEvents;
    const note = createNoteTimelineWriter({ repository, clock });
    note.emitNote({ workflow: "person-lookup", address: { workerId: "person-lookup-worker-1", spanPath: "worker" },
      level: "step", message: "Verified benchmark note" });
    note.emitNote({ workflow: "person-lookup", address: { workerId: "person-lookup-worker-1", spanPath: "worker" },
      level: "debug", message: "Excluded benchmark note" });
    createDebugEventWriter({ repository, clock, build: "test" }).emit({
      category: "worker", phase: "settled", area: "log-test", code: "LOG_TEST", correlationId: "be50ab72-e0ca-4e76-8a58-43b30049a360",
    });

    const logs = openLogDatabases(path, stateRoot);
    try {
      logs.reconcile();
      logs.reconcile();
      assert.deepEqual(logs.pragmas(), [
        { journalMode: "wal", synchronous: 1, secureDelete: 1, userVersion: 4 },
        { journalMode: "wal", synchronous: 1, secureDelete: 1, userVersion: 2 },
      ]);
      assert.equal(database.inspectSchema().pragmas.synchronous, 2);
      using state = new DatabaseSync(path, { readOnly: true });
      using timeline = new DatabaseSync(join(stateRoot, "timeline.db"), { readOnly: true });
      using dashboard = new DatabaseSync(join(stateRoot, "dashboard.db"), { readOnly: true });
      for (const [sidecar, table] of [[timeline, "timeline_events"], [dashboard, "debug_events"]] as const) {
        assert.deepEqual(sidecar.prepare(`SELECT * FROM ${table} ORDER BY cursor`).all(),
          state.prepare(`SELECT * FROM ${table} ORDER BY cursor`).all());
      }
      assert.equal(timeline.prepare("SELECT rowid FROM timeline_notes_fts WHERE timeline_notes_fts MATCH 'verified'").all().length, 1);
      assert.equal(timeline.prepare("SELECT rowid FROM timeline_notes_fts WHERE timeline_notes_fts MATCH 'excluded'").all().length, 0);
      const binding = database.getMeta();
      assert.ok(binding.installationId && binding.profileId);
      const reader = openTimelineLogReader(stateRoot, { installationId: binding.installationId, profileId: binding.profileId }, 250);
      try {
        note.emitNote({ workflow: "person-lookup", address: { workerId: "person-lookup-worker-1", spanPath: "worker" },
          level: "step", message: "State-only benchmark note" });
        const matches = reader.searchStepNotes("chma");
        assert.deepEqual(matches.map(record => record.payload.kind === "note" ? record.payload.note.message : undefined), ["Verified benchmark note"]);
        assert.deepEqual(reader.page({}), repository.page({}).slice(0, -1));
        const since = reader.highWaterMark();
        note.emitNote({ workflow: "person-lookup", address: { workerId: "person-lookup-worker-1", spanPath: "worker" },
          level: "step", message: "Later worker publication" });
        const newer = repository.page({ after: since }).at(-1);
        assert.ok(newer);
        logs.apply([{ kind: "append", row: newer }]);
        assert.deepEqual(reader.page({ after: since }), repository.page({ after: since }));
      } finally { reader.close(); }
      repository.pruneBefore("2026-12-01");
      repository.pruneDebugBefore("2026-12-01");
      logs.reconcile();
      assert.equal(timeline.prepare("SELECT rowid FROM timeline_notes_fts").all().length, 0);
      assert.equal(dashboard.prepare("SELECT id FROM debug_events").all().length, 0);
    } finally { logs.close(); }
  } finally { await dispose(); }
});

it("refuses unfiltered diagnostics for a deleted run while its sidecar purge is pending", async () => {
  const { database, clock, path, profile, stateRoot, dispose } = await openAuthorityHarness();
  const { admission } = profile;
  try {
    database.authority.runs.enqueue(QUEUED_RUN);
    const runId = RunIdSchema.parse(QUEUED_RUN.envelope.runId);
    const workflow = WorkflowIdSchema.parse(QUEUED_RUN.envelope.workflow);
    const now = clock.now().toISOString();
    const terminal = database.authority.runs.transition({ runId, expectedVersion: QUEUED_RUN.version, now,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now } });
    assert.equal(terminal.state, "applied");
    const writer = createDebugEventWriter({ repository: database.authority.timelineEvents, clock, build: "test" });
    const { record } = writer.emit({ category: "worker", phase: "failed", correlationId: "pending-purge" }, { kind: "run", runId }, workflow);
    const logs = openLogDatabases(path, stateRoot);
    try {
      logs.reconcile();
      const read = () => AuthorityDatabase.inspectTimelinePageReadOnly(admission, path, { limit: 10 }).records;
      assert.deepEqual(read().map(row => row.eventId), [record.eventId]);

      const pending: LogMutation[] = [];
      database.bindLogPublisher(mutation => { pending.push(mutation); });
      database.authority.commands.insert({ commandId: UUID_7, requestedAt: now, requestedBy: "local-operator", source: "queue",
        family: "run", type: "delete", target: { runId, expectedVersion: terminal.run.version } });
      database.authority.runs.delete({ runId, origin: "queue", commandId: UUID_7, cascadeRunIds: [runId], now });
      assert.equal(database.authority.runs.get(runId), undefined);
      assert.deepEqual(pending, [{ kind: "purge-runs", runIds: [runId] }]);
      const reader = openDashboardLogReader(stateRoot, admission.profileBinding, 250);
      try { assert.deepEqual(reader.page({}).map(row => row.eventId), [record.eventId]); }
      finally { reader.close(); }

      assert.throws(read, /timeline-event-owner-missing/u);
      logs.apply(pending);
      assert.deepEqual(read(), []);
    } finally { logs.close(); }
  } finally { await dispose(); }
});

it("refuses a foreign version-one timeline without migrating it or switching journal mode", async () => {
  const { path, stateRoot, dispose } = await openAuthorityHarness();
  try {
    openLogDatabases(path, stateRoot).close();
    const timelinePath = join(stateRoot, "timeline.db");
    {
      using timeline = new DatabaseSync(timelinePath);
      timeline.exec(`PRAGMA journal_mode=DELETE;
        DROP TRIGGER timeline_events_removal;
        DROP TRIGGER activity_timing_insert;
        DROP TRIGGER activity_timing_delete;
        DROP TABLE activity_timing_revision;
        DROP TABLE log_position;
        DROP TABLE timeline_notes_fts;
        CREATE VIRTUAL TABLE timeline_notes_fts USING fts5(message);
        INSERT INTO timeline_notes_fts(timeline_notes_fts,rank) VALUES('secure-delete',1);
        UPDATE log_owner SET profile_id='33a627de-084a-4b79-a019-766fbc0051bf';
        PRAGMA user_version=1;`);
    }
    const before = readFileSync(timelinePath);
    assert.throws(() => openLogDatabases(path, stateRoot).close(), /log-database-owner-mismatch/u);
    assert.deepEqual(readFileSync(timelinePath), before);
  } finally { await dispose(); }
});

it("keeps settled operation evidence in state and refuses it through log ingress", async () => {
  const profile = await createBoundProfileFixture();
  try {
    const { database } = openConfirmedRetentionDatabase(profile.path, "2026-09-08T12:00:00.000Z",
      currentAtomicWriteFixture(ATOMIC_WRITE_COMMIT), WRITE_INTENT_ATTEMPTING, WRITE_ATTEMPT);
    try {
      const confirmation = database.authority.timelineEvents.page({ limit: 100 }).find(row => row.payload.kind === "operation-confirmed");
      assert.ok(confirmation !== undefined);
      assert.equal(MirrorLogRecordSchema.safeParse(confirmation).success, false);
      const logs = openLogDatabases(profile.path, profile.stateRoot);
      try {
        logs.reconcile();
        using timeline = new DatabaseSync(join(profile.stateRoot, "timeline.db"), { readOnly: true });
        assert.equal(timeline.prepare("SELECT id FROM timeline_events WHERE id=?").get(confirmation.eventId), undefined);
        assert.deepEqual(database.authority.timelineEvents.get(confirmation.eventId), confirmation);
      } finally { logs.close(); }
    } finally { database.close(); }
  } finally { await profile.close(); }
});

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { it, vi } from "vitest";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { LogMutationSchema, type LogMutation } from "../../../../src/backend/storage/events/log-mutations.js";
import { startLogWriter } from "../../../../src/backend/storage/events/log-writer.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { historyArchivePath, writeHistoryArchive } from "../../../../src/backend/storage/sqlite/isolated-history-store.js";
import { adoptPredecessorLogs } from "../../../../src/backend/storage/sqlite/log-database-maintenance.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { openDashboardLogReader, openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { assertPredecessorLogParity, timelineEventColumns } from "../../../../src/backend/storage/sqlite/timeline-repository.js";
import { TimelineEventRecordSchema, type TimelineAppend, type TimelineRepository } from "../../../../src/models/events/timeline.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { IsoInstantSchema, RunIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { openAuthorityHarness } from "../../../support/helpers/phase1f-executor-harness.js";
import { createBoundProfileFixture, openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";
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

const PREDECESSOR = 56;

function predecessorLogRepository(state: DatabaseSync): TimelineRepository {
  const append = (input: unknown) => {
    const record = input as TimelineAppend;
    const table = record.payload.kind === "debug" ? "debug_events" : "timeline_events";
    const cursor = Number(state.prepare(`SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='${table}'),0)+1 AS cursor`).get()?.cursor);
    const columns = timelineEventColumns(TimelineEventRecordSchema.parse({ ...record, cursor }));
    const row = table === "timeline_events" ? columns : {
      cursor, id: columns.id, workflow: columns.workflow, run_id: columns.run_id, worker_id: columns.worker_id,
      occurred_at: columns.occurred_at, recorded_at: columns.recorded_at, retention_date: columns.retention_date,
      pinned: record.payload.kind === "debug" && record.payload.event.pinned === true ? 1 : 0, payload_json: columns.payload_json };
    state.prepare(`INSERT INTO ${table}(${Object.keys(row).join(",")}) VALUES(${Object.keys(row).map(() => "?").join(",")})`)
      .run(...Object.values(row));
    return { state: "queued" as const };
  };
  return { append, get: () => undefined } as unknown as TimelineRepository;
}

async function stoppedMirroredLogs() {
  const fixture = await storageRecoveryFixture(7);
  try {
    {
      using state = new DatabaseSync(fixture.path);
      for (const migration of SQLITE_MIGRATIONS) {
        if (migration.version <= 7 || migration.version > PREDECESSOR) continue;
        for (const statement of migration.statements) state.exec(statement);
      }
      state.exec(`UPDATE database_states SET schema_version=${String(PREDECESSOR)}; PRAGMA user_version=${String(PREDECESSOR)}`);
      const repository = predecessorLogRepository(state);
      createNoteTimelineWriter({ repository, clock: fixture.clock }).emitNote({
        workflow: "person-lookup", address: { workerId: "person-lookup-worker-1", spanPath: "worker" },
        level: "step", message: "Retained before the log cutover",
      });
      createDebugEventWriter({ repository, clock: fixture.clock, build: "test" }).emit({
        category: "worker", phase: "settled", correlationId: "log-cutover",
      });
      adoptPredecessorLogs(state, fixture.root);
    }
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
    assert.equal(report.fromSchemaVersion, PREDECESSOR);
    using state = new DatabaseSync(fixture.path, { readOnly: true });
    assert.deepEqual(state.prepare(`SELECT name FROM sqlite_schema
      WHERE tbl_name IN ('timeline_events','debug_events')`).all(), []);
    using timeline = new DatabaseSync(join(fixture.root, "timeline.db"), { readOnly: true });
    using dashboard = new DatabaseSync(join(fixture.root, "dashboard.db"), { readOnly: true });
    assert.equal(timeline.prepare("SELECT count(*) AS n FROM timeline_notes_fts WHERE timeline_notes_fts MATCH 'cutover'").get()?.n, 1);
    assert.equal(timeline.prepare("SELECT count(*) AS n FROM timeline_events WHERE kind='note'").get()?.n, 1);
    assert.equal(dashboard.prepare("SELECT count(*) AS n FROM debug_events").get()?.n, 1);
    assert.match(String(dashboard.prepare("SELECT payload_json FROM debug_events").get()?.payload_json), /log-cutover/u);
  } finally { await fixture.dispose(); }
});

it("keeps a mirrored native note searchable on first startup after the stopped archive grows", async () => {
  const fixture = await stoppedMirroredLogs();
  const source = await openAuthorityHarness();
  try {
    const binding = fixture.admission.profileBinding;
    const archivePath = historyArchivePath(fixture.root);
    mkdirSync(dirname(archivePath), { recursive: true, mode: 0o700 });
    {
      using db = new DatabaseSync(source.path, { readOnly: true });
      writeHistoryArchive(db, archivePath, binding, { at: IsoInstantSchema.parse(fixture.clock.now().toISOString()) });
    }
    chmodSync(archivePath, 0o600);
    let native: ReturnType<typeof TimelineEventRecordSchema.parse>;
    {
      using state = new DatabaseSync(fixture.path, { readOnly: true });
      native = TimelineEventRecordSchema.parse(JSON.parse(String(state.prepare("SELECT payload_json FROM timeline_events WHERE kind='note'").get()?.payload_json)));
    }
    if (native.payload.kind !== "note") throw new Error("native note required");
    const eventId = native.eventId;
    const archivedNote = TimelineEventRecordSchema.parse({
      ...native, eventId: randomUUID(), cursor: native.cursor + 10,
      payload: { kind: "note", note: { ...native.payload.note, message: "Archived imported note" } },
    });
    const addedNote = TimelineEventRecordSchema.parse({ ...archivedNote, eventId: randomUUID(), cursor: archivedNote.cursor + 10 });
    const insertArchiveNote = (record: ReturnType<typeof TimelineEventRecordSchema.parse>) => {
      using archive = new DatabaseSync(archivePath);
      const row = timelineEventColumns(record);
      archive.prepare(`INSERT INTO timeline_events(${Object.keys(row).join(",")}) VALUES(${Object.keys(row).map(() => "?").join(",")})`)
        .run(...Object.values(row));
    };
    insertArchiveNote(archivedNote);
    {
      using timeline = new DatabaseSync(join(fixture.root, "timeline.db"));
      timeline.exec("DELETE FROM timeline_events");
      const shiftedNative = TimelineEventRecordSchema.parse({ ...native, cursor: native.cursor + archivedNote.cursor });
      for (const record of [archivedNote, shiftedNative]) {
        const row = timelineEventColumns(record);
        timeline.prepare(`INSERT INTO timeline_events(${Object.keys(row).join(",")}) VALUES(${Object.keys(row).map(() => "?").join(",")})`)
          .run(...Object.values(row));
      }
      timeline.prepare("UPDATE log_position SET history='prior-archive',cursor=?,history_through=?").run(shiftedNative.cursor, archivedNote.cursor);
      assert.deepEqual(timeline.prepare("SELECT id FROM timeline_events ORDER BY id").all().map(row => row.id), [eventId, archivedNote.eventId].sort());
      timeline.exec("DROP TABLE expired_run_evidence; ALTER TABLE log_position DROP COLUMN history_through; PRAGMA user_version=4");
      assert.equal(timeline.prepare("PRAGMA user_version").get()?.user_version, 4);
    }
    insertArchiveNote(addedNote);
    assert.equal((await fixture.run()).state, "upgraded");
    const writer = startLogWriter({ statePath: fixture.path, root: fixture.root, onFault: () => {} });
    try {
      await writer.ready;
      const reader = openTimelineLogReader(fixture.root, binding, 250);
      try {
        assert.deepEqual(reader.searchStepNotes("cutover").map(row => row.eventId), [eventId]);
        assert.ok(reader.searchStepNotes("cutover").every(row => row.cursor > addedNote.cursor));
        assert.deepEqual(reader.searchStepNotes("imported").map(row => row.eventId).sort(), [archivedNote.eventId, addedNote.eventId].sort());
      } finally { reader.close(); }
    } finally { await writer.close(); }
  } finally { await source.dispose(); await fixture.dispose(); }
});

it("rejects missing, null and task kinds in the run-evidence span CHECK", async () => {
  const { path, dispose } = await openAuthorityHarness();
  try {
    using state = new DatabaseSync(path);
    const insert = state.prepare(`INSERT INTO run_evidence(id,kind,occurred_at,recorded_at,retention_date,retention_class,payload_json)
      VALUES(?,'span.ended','fixture','fixture','fixture','ordinary',?)`);
    for (const kind of [undefined, null, "task"]) {
      assert.throws(() => insert.run(randomUUID(), JSON.stringify({ payload: { event: { kind } } })), /CHECK constraint failed/u);
    }
  } finally { await dispose(); }
});

it("copies a predecessor row the log file is missing before it drops the state table", async () => {
  const fixture = await stoppedMirroredLogs();
  try {
    {
      using timeline = new DatabaseSync(join(fixture.root, "timeline.db"));
      timeline.exec("DELETE FROM timeline_events");
    }
    assert.equal((await fixture.run()).state, "upgraded");
    using timeline = new DatabaseSync(join(fixture.root, "timeline.db"), { readOnly: true });
    assert.equal(timeline.prepare("SELECT count(*) AS n FROM timeline_notes_fts WHERE timeline_notes_fts MATCH 'cutover'").get()?.n, 1);
  } finally { await fixture.dispose(); }
});

it("proves parity by event id and content, and names a missing or diverged row", () => {
  using state = new DatabaseSync(":memory:");
  using timeline = new DatabaseSync(":memory:");
  using dashboard = new DatabaseSync(":memory:");
  const columns = "cursor INTEGER PRIMARY KEY, id TEXT, workflow TEXT, run_id TEXT, worker_id TEXT, kind TEXT, occurred_at TEXT, recorded_at TEXT, retention_date TEXT, retention_class TEXT, operation_id TEXT, operation_generation INTEGER, confirmed_at TEXT, system TEXT, payload_json TEXT";
  const debugColumns = "cursor INTEGER PRIMARY KEY, id TEXT, workflow TEXT, run_id TEXT, worker_id TEXT, occurred_at TEXT, recorded_at TEXT, retention_date TEXT, pinned INTEGER, payload_json TEXT";
  for (const db of [state, timeline]) db.exec(`CREATE TABLE timeline_events (${columns})`);
  for (const db of [state, dashboard]) db.exec(`CREATE TABLE debug_events (${debugColumns})`);
  const captured: TimelineAppend[] = [];
  createNoteTimelineWriter({ repository: { append: (input: unknown) => { captured.push(input as TimelineAppend); return { state: "queued" }; } } as unknown as TimelineRepository,
    clock: systemClock }).emitNote({ workflow: "person-lookup", address: { workerId: "person-lookup-worker-1", spanPath: "worker" }, level: "step", message: "Parity" });
  const row = timelineEventColumns(TimelineEventRecordSchema.parse({ ...captured[0], cursor: 1 }));
  const insert = (db: DatabaseSync, value: typeof row) => db.prepare(`INSERT INTO timeline_events(${Object.keys(value).join(",")}) VALUES(${Object.keys(value).map(() => "?").join(",")})`)
    .run(...Object.values(value));
  insert(state, row);
  assert.throws(() => { assertPredecessorLogParity(state, { timeline, dashboard }); }, /log-database-migration-mismatch: timeline_events/u);
  insert(timeline, timelineEventColumns(TimelineEventRecordSchema.parse({ ...captured[0], cursor: 9 })));
  assertPredecessorLogParity(state, { timeline, dashboard });
  timeline.prepare("UPDATE timeline_events SET payload_json=json_set(payload_json,'$.payload.note.message','Diverged')").run();
  assert.throws(() => { assertPredecessorLogParity(state, { timeline, dashboard }); }, /log-database-migration-mismatch: timeline_events/u);
});

it("refuses the stopped upgrade on a diverged debug row and leaves both state tables in place", async () => {
  const fixture = await stoppedMirroredLogs();
  try {
    {
      using dashboard = new DatabaseSync(join(fixture.root, "dashboard.db"));
      dashboard.exec(`UPDATE debug_events SET payload_json=json_set(payload_json,'$.payload.event.correlationId','different-event')`);
    }
    await assert.rejects(fixture.run(), /log-database.*mismatch/u);
    using state = new DatabaseSync(fixture.path, { readOnly: true });
    assert.equal(state.prepare("PRAGMA user_version").get()?.user_version, PREDECESSOR);
    assert.equal(state.prepare("SELECT count(*) AS n FROM timeline_events").get()?.n, 1);
    assert.equal(state.prepare("SELECT count(*) AS n FROM debug_events").get()?.n, 1);
  } finally { await fixture.dispose(); }
});

it("hands log rows only to the log files, which assign their cursors and prune them", async () => {
  const { database, clock, path, stateRoot, dispose } = await openAuthorityHarness();
  try {
    const published: LogMutation[] = [];
    database.bindLogPublisher(mutation => { published.push(mutation); });
    const repository = database.authority.timelineEvents;
    const note = createNoteTimelineWriter({ repository, clock });
    note.emitNote({ workflow: "person-lookup", address: { workerId: "person-lookup-worker-1", spanPath: "worker" },
      level: "step", message: "Verified benchmark note" });
    note.emitNote({ workflow: "person-lookup", address: { workerId: "person-lookup-worker-1", spanPath: "worker" },
      level: "debug", message: "Excluded benchmark note" });
    createDebugEventWriter({ repository, clock, build: "test" }).emit({
      category: "worker", phase: "settled", area: "log-test", code: "LOG_TEST", correlationId: "be50ab72-e0ca-4e76-8a58-43b30049a360",
    });
    assert.deepEqual(published.map(mutation => mutation.kind === "append" ? mutation.record.payload.kind : mutation.kind), ["note", "note", "debug"]);
    for (const mutation of published) assert.equal(LogMutationSchema.safeParse(mutation).success, true);
    using state = new DatabaseSync(path, { readOnly: true });
    assert.equal(state.prepare("SELECT count(*) AS n FROM run_evidence").get()?.n, 0);
    assert.deepEqual(repository.page({}), []);

    const logs = openLogDatabases(path, stateRoot);
    try {
      logs.reconcile();
      assert.deepEqual(logs.pragmas(), [
        { journalMode: "wal", synchronous: 1, secureDelete: 1, userVersion: 6 },
        { journalMode: "wal", synchronous: 1, secureDelete: 1, userVersion: 2 },
      ]);
      assert.equal(database.dashboard.inspectSchema().pragmas.synchronous, 2);
      logs.apply(published);
      using timeline = new DatabaseSync(join(stateRoot, "timeline.db"), { readOnly: true });
      using dashboard = new DatabaseSync(join(stateRoot, "dashboard.db"), { readOnly: true });
      assert.deepEqual(timeline.prepare("SELECT cursor FROM timeline_events ORDER BY cursor").all().map(row => row.cursor), [1, 2]);
      assert.equal(dashboard.prepare("SELECT count(*) AS n FROM debug_events").get()?.n, 1);
      assert.equal(timeline.prepare("SELECT rowid FROM timeline_notes_fts WHERE timeline_notes_fts MATCH 'verified'").all().length, 1);
      assert.equal(timeline.prepare("SELECT rowid FROM timeline_notes_fts WHERE timeline_notes_fts MATCH 'excluded'").all().length, 0);
      const binding = database.getMeta();
      assert.ok(binding.installationId && binding.profileId);
      const reader = openTimelineLogReader(stateRoot, { installationId: binding.installationId, profileId: binding.profileId }, 250);
      try {
        const matches = reader.searchStepNotes("chma");
        assert.deepEqual(matches.map(record => record.payload.kind === "note" ? record.payload.note.message : undefined), ["Verified benchmark note"]);
        const since = reader.highWaterMark();
        published.length = 0;
        note.emitNote({ workflow: "person-lookup", address: { workerId: "person-lookup-worker-1", spanPath: "worker" },
          level: "step", message: "Later worker publication" });
        logs.apply(published);
        assert.deepEqual(reader.page({ after: since }).map(record => record.payload.kind === "note" ? record.payload.note.message : undefined),
          ["Later worker publication"]);
        using rows = vi.spyOn(StatementSync.prototype, "all");
        assert.deepEqual(reader.searchStepNotes("V").map(row => row.cursor), [1]);
        assert.equal(rows.mock.results.flatMap(result => result.type === "return" ? result.value : []).length, 1);
        published.length = 0;
        ["Éclair", "Unrelated", "École"].forEach(message => {
          note.emitNote({ workflow: "person-lookup", address: { workerId: "person-lookup-worker-1", spanPath: "worker" }, level: "step", message });
        });
        logs.apply(published);
        rows.mockClear();
        const short = reader.searchStepNotes(" ÉC ");
        assert.deepEqual(short.map(row => row.cursor), [4, 6]);
        assert.equal(rows.mock.results.flatMap(result => result.type === "return" ? result.value : []).length, 2);
        assert.deepEqual(reader.searchStepNotes("%"), []);
        assert.throws(() => reader.searchStepNotes("a".repeat(257)));
        published.length = 0;
        const append = (message: string) => note.emitNote({
          workflow: "person-lookup", address: { workerId: "person-lookup-worker-1", spanPath: "worker" }, level: "step", message,
        });
        assert.throws(() => append(""), /message/u);
        append("50%");
        append("step_name");
        append("prefix\0QZ");
        logs.apply(published);
        using raw = new DatabaseSync(join(stateRoot, "timeline.db"));
        const empty = raw.prepare("UPDATE timeline_events SET payload_json=json_set(payload_json,'$.payload.note.message','') WHERE cursor=5");
        assert.equal(empty.run().changes, 1);
        assert.deepEqual(reader.searchStepNotes("%").map(row => row.cursor), [7]);
        assert.deepEqual(reader.searchStepNotes("_").map(row => row.cursor), [8]);
        assert.deepEqual(reader.searchStepNotes("qz").map(row => row.cursor), [9]);
      } finally { reader.close(); }
      published.length = 0;
      repository.pruneLogs({ timelineBefore: "2099-01-01", debugBefore: "2099-01-01" });
      assert.deepEqual(published, [{ kind: "prune", timelineBefore: "2099-01-01", debugBefore: "2099-01-01" }]);
      logs.apply(published);
      assert.equal(timeline.prepare("SELECT rowid FROM timeline_notes_fts").all().length, 0);
      assert.equal(dashboard.prepare("SELECT id FROM debug_events").all().length, 0);
    } finally { logs.close(); }
  } finally { await dispose(); }
});

it("keeps only the pinned unscoped debug event unchanged after a combined prune", async () => {
  const { database, clock, path, stateRoot, dispose } = await openAuthorityHarness();
  try {
    const pending: LogMutation[] = [];
    database.bindLogPublisher(mutation => { pending.push(mutation); });
    const writer = createDebugEventWriter({ repository: database.authority.timelineEvents, clock, build: "test" });
    for (const pinned of [true, false]) {
      assert.equal(writer.emit({ category: "worker", phase: "failed", correlationId: randomUUID(), pinned }).state, "queued");
    }
    const logs = openLogDatabases(path, stateRoot);
    try {
      logs.apply(pending);
      using debug = new DatabaseSync(join(stateRoot, "dashboard.db"), { readOnly: true });
      const rows = () => debug.prepare("SELECT id,pinned,payload_json FROM debug_events ORDER BY cursor").all();
      const beforePrune = rows();
      assert.deepEqual(beforePrune.map(row => row.pinned), [1, 0]);
      const meta = database.getMeta();
      const prune = logs.apply([{ kind: "prune", timelineBefore: "2099-01-01", debugBefore: "2099-01-01" }]);
      assert.equal(prune.pruneDeferred, false);
      assert.deepEqual(rows(), [beforePrune[0]]);
      assert.deepEqual(database.getMeta(), meta);
    } finally { logs.close(); }
  } finally { await dispose(); }
});

it("does not revive expired evidence when the writer starts again", async () => {
  const { database, clock, path, stateRoot, dispose } = await openAuthorityHarness();
  try {
    const run = QUEUED_RUN;
    database.authority.runs.enqueue(run);
    const repository = database.authority.timelineEvents;
    const { runId, workflow, traceId, attempt } = run.envelope;
    createTimelineEmitter({ repository, clock }).emit({ t: "gate.opened", ts: clock.now().toISOString(),
      runId, workflow, traceId, attempt, spanPath: traceId, gate: "synthetic-gate" });
    const [evidence] = repository.page({});
    assert.ok(evidence);
    const writer = startLogWriter({ statePath: path, root: stateRoot, onFault: () => {} });
    try {
      await writer.ready;
      using timeline = new DatabaseSync(join(stateRoot, "timeline.db"), { readOnly: true });
      const logged = () => timeline.prepare("SELECT id FROM timeline_events WHERE id=?").get(evidence.eventId)?.id;
      assert.equal(logged(), evidence.eventId);
      const now = clock.now().toISOString();
      assert.equal(database.authority.runs.transition({ runId, expectedVersion: run.version, now,
        lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now } }).state, "applied");
      writer.publish({ kind: "prune", timelineBefore: "2099-01-01" });
      await writer.flush();
      assert.equal(logged(), undefined);
    } finally { await writer.close(); }
    const restarted = startLogWriter({ statePath: path, root: stateRoot, onFault: () => {} });
    try {
      await restarted.ready;
      using timeline = new DatabaseSync(join(stateRoot, "timeline.db"), { readOnly: true });
      assert.equal(timeline.prepare("SELECT id FROM timeline_events WHERE id=?").get(evidence.eventId), undefined);
      assert.equal(repository.get(evidence.eventId)?.eventId, evidence.eventId);
    } finally { await restarted.close(); }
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
    const pending: LogMutation[] = [];
    database.bindLogPublisher(mutation => { pending.push(mutation); });
    const writer = createDebugEventWriter({ repository: database.authority.timelineEvents, clock, build: "test" });
    assert.equal(writer.emit({ category: "worker", phase: "failed", correlationId: "pending-purge" }, { kind: "run", runId }, workflow).state, "queued");
    const [appended] = pending;
    assert.ok(appended?.kind === "append");
    const record = appended.record;
    const logs = openLogDatabases(path, stateRoot);
    try {
      logs.reconcile();
      logs.apply(pending.splice(0));
      const read = () => AuthorityDatabase.stopped.inspectTimelinePageReadOnly(admission, path, { limit: 10 }).records;
      assert.deepEqual(read().map(row => row.eventId), [record.eventId]);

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

it("purges a deleted run's log rows at restart when the writer never received its purge", async () => {
  const { database, clock, path, stateRoot, dispose } = await openAuthorityHarness();
  try {
    database.authority.runs.enqueue(QUEUED_RUN);
    const runId = RunIdSchema.parse(QUEUED_RUN.envelope.runId);
    const workflow = WorkflowIdSchema.parse(QUEUED_RUN.envelope.workflow);
    const now = clock.now().toISOString();
    const terminal = database.authority.runs.transition({ runId, expectedVersion: QUEUED_RUN.version, now,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now } });
    assert.equal(terminal.state, "applied");
    const pending: LogMutation[] = [];
    database.bindLogPublisher(mutation => { pending.push(mutation); });
    const { traceId, attempt } = QUEUED_RUN.envelope;
    createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock }).emitNote({ workflow,
      address: { runId, attempt, traceId, spanPath: traceId }, level: "step", message: "Crashbefore purge" });
    createDebugEventWriter({ repository: database.authority.timelineEvents, clock, build: "test" })
      .emit({ category: "worker", phase: "failed", correlationId: "crash-before-purge" }, { kind: "run", runId }, workflow);
    const logs = openLogDatabases(path, stateRoot);
    try { logs.reconcile(); logs.apply(pending.splice(0)); } finally { logs.close(); }
    using timeline = new DatabaseSync(join(stateRoot, "timeline.db"), { readOnly: true });
    using dashboard = new DatabaseSync(join(stateRoot, "dashboard.db"), { readOnly: true });
    const rows = () => [timeline.prepare("SELECT count(*) AS n FROM timeline_events WHERE run_id=?").get(runId)?.n,
      timeline.prepare("SELECT count(*) AS n FROM timeline_notes_fts WHERE timeline_notes_fts MATCH 'crashbefore'").get()?.n,
      dashboard.prepare("SELECT count(*) AS n FROM debug_events WHERE run_id=?").get(runId)?.n];
    assert.deepEqual(rows(), [1, 1, 1]);

    database.authority.commands.insert({ commandId: UUID_7, requestedAt: now, requestedBy: "local-operator", source: "queue",
      family: "run", type: "delete", target: { runId, expectedVersion: terminal.run.version } });
    database.authority.runs.delete({ runId, origin: "queue", commandId: UUID_7, cascadeRunIds: [runId], now });
    assert.deepEqual(pending.splice(0), [{ kind: "purge-runs", runIds: [runId] }]);
    assert.deepEqual(rows(), [1, 1, 1]);
    const beforeReconcile = openLogDatabases(path, stateRoot);
    try {
      const prune = beforeReconcile.apply([{ kind: "prune", timelineBefore: "2099-01-01", debugBefore: "2099-01-01" }]);
      assert.equal(prune.pruneDeferred, false);
    } finally { beforeReconcile.close(); }
    assert.deepEqual(rows(), [1, 1, 1]);
    const restarted = openLogDatabases(path, stateRoot);
    try { restarted.reconcile(); } finally { restarted.close(); }
    assert.deepEqual(rows(), [0, 0, 0]);
  } finally { await dispose(); }
});

it("returns an exact log retry and refuses a different row under the same event id", async () => {
  const { database, clock, path, stateRoot, dispose } = await openAuthorityHarness();
  try {
    const pending: LogMutation[] = [];
    database.bindLogPublisher(mutation => { pending.push(mutation); });
    createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock }).emitNote({ workflow: "person-lookup",
      address: { workerId: "person-lookup-worker-1", spanPath: "worker" }, level: "step", message: "Retried note" });
    const [appended] = pending;
    assert.ok(appended?.kind === "append");
    const logs = openLogDatabases(path, stateRoot);
    try {
      logs.reconcile();
      assert.deepEqual(logs.apply([appended]).results, ["inserted"]);
      assert.deepEqual(logs.apply([appended]).results, ["existing"]);
      using timeline = new DatabaseSync(join(stateRoot, "timeline.db"), { readOnly: true });
      assert.equal(timeline.prepare("SELECT count(*) AS n FROM timeline_events").get()?.n, 1);
      const changed = { ...appended, record: { ...appended.record, recordedAt: "2099-01-01T00:00:00.000Z" } } as typeof appended;
      assert.deepEqual(logs.apply([changed]).results, ["timeline-event-identity-conflict"]);
      assert.equal(timeline.prepare("SELECT count(*) AS n FROM timeline_events").get()?.n, 1);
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

it("refuses a current dashboard with a missing schema object without repairing it", async () => {
  const { path, stateRoot, dispose } = await openAuthorityHarness();
  try {
    const dashboardPath = join(stateRoot, "dashboard.db");
    {
      using raw = new DatabaseSync(dashboardPath);
      raw.exec("DROP INDEX debug_events_run_idx");
    }
    const before = readFileSync(dashboardPath);
    assert.throws(() => openLogDatabases(path, stateRoot).close(), /log-database-schema-mismatch/u);
    assert.deepEqual(readFileSync(dashboardPath), before);
  } finally { await dispose(); }
});

it("keeps settled operation evidence in state and refuses it through log ingress", async () => {
  const profile = await createBoundProfileFixture();
  try {
    const { database } = openConfirmedRetentionDatabase({ path: profile.path, ts: "2026-09-08T12:00:00.000Z",
      commit: currentAtomicWriteFixture(ATOMIC_WRITE_COMMIT), intent: WRITE_INTENT_ATTEMPTING, attempt: WRITE_ATTEMPT });
    try {
      const confirmation = database.authority.timelineEvents.page({ limit: 100 }).find(row => row.payload.kind === "operation-confirmed");
      assert.ok(confirmation !== undefined);
      const append = Object.fromEntries(Object.entries(confirmation).filter(([key]) => key !== "cursor"));
      assert.equal(LogMutationSchema.safeParse({ kind: "append", record: append }).success, false);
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

it("delivers queued logs across failed commit callbacks and reports every failure in order", async () => {
  const { database, clock, dispose } = await openAuthorityHarness();
  try {
    const first = new Error("first-publication");
    const second = new Error("second-publication");
    const delivered: string[] = [];
    database.bindLogPublisher(mutation => { delivered.push(mutation.kind); });
    const writer = createDebugEventWriter({ repository: database.authority.timelineEvents, clock, build: "test" });
    assert.throws(() => database.withAuthorityTransaction(() => {
      database.afterAuthorityCommit(() => { throw first; });
      writer.emit({ category: "worker", phase: "settled", correlationId: "committed-log" });
      database.afterAuthorityCommit(() => { throw second; });
      database.afterAuthorityCommit(() => { delivered.push("last"); });
      assert.deepEqual(delivered, []);
    }), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [first, second]);
      return true;
    });
    database.withAuthorityTransaction(() => undefined);
    assert.deepEqual(delivered, ["append", "last"]);
  } finally { await dispose(); }
});

it("releases writer ownership without letting old cleanup detach a rebound log publisher", async () => {
  const fixture = await openBoundDatabaseFixture("publisher-rebind");
  const { database } = fixture;
  try {
    const published: LogMutation[] = [];
    const publish = (mutation: LogMutation) => { published.push(mutation); };
    const writer = createDebugEventWriter({ repository: database.authority.timelineEvents, clock: systemClock, build: "test" });
    const append = () => writer.emit({ category: "worker", phase: "settled", correlationId: "publisher-rebind" });
    const release = database.bindLogPublisher(publish, "writer-thread");
    assert.throws(append, /debug-log-writer-thread-required/u);
    release();
    assert.throws(append, /log-publisher-unavailable/u);
    const releaseCurrent = database.bindLogPublisher(publish);
    release();
    assert.equal(append().state, "queued");
    assert.equal(published.length, 1);
    releaseCurrent();
    assert.throws(append, /log-publisher-unavailable/u);
  } finally { await fixture.close(); }
});

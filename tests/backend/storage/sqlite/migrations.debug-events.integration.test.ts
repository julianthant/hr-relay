import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "vitest";
import { z } from "zod";
import { createDebugEventWriter } from "../../../../src/backend/logs/debug-events.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, SQLITE_MIGRATIONS, auditMigrationTableCoverage, migrationTableNames } from "../../../../src/backend/storage/sqlite/migrations.js";
import { openDashboardLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { DEBUG_EVENTS_MIGRATION, timelineEventColumns } from "../../../../src/backend/storage/sqlite/timeline-repository.js";
import { TimelineEventRecordSchema, type TimelineAppend, type TimelineRepository } from "../../../../src/models/events/timeline.js";
import { WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { restoreSchema38DebugEvents } from "../../../support/fixtures/storage/historical-run-schema.js";
import { storageRecoveryFixture } from "../../../support/helpers/integration/storage-recovery-fixture.js";

const PREDECESSOR = 56;
const AT = new Date("2026-11-20T12:00:00.000Z");
const databases: DatabaseSync[] = [];
afterEach(() => databases.splice(0).forEach(database => database.close()));

/** A store as schema 56 left it: its log rows in its own timeline_events and debug_events. */
function predecessorStore() {
  const database = new DatabaseSync(":memory:"); databases.push(database);
  database.exec("PRAGMA foreign_keys=ON");
  for (const migration of SQLITE_MIGRATIONS.filter(item => item.version <= PREDECESSOR)) for (const statement of migration.statements) database.exec(statement);
  database.exec(`PRAGMA user_version=${String(PREDECESSOR)}`);
  return database;
}

/** Writes each log row where a schema-56 store kept it, at the next cursor of its own table. */
function predecessorLogs(database: DatabaseSync) {
  const append = (input: unknown) => {
    const record = input as TimelineAppend;
    const table = record.payload.kind === "debug" ? "debug_events" : "timeline_events";
    const cursor = Number(database.prepare(`SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='${table}'),0)+1 AS cursor`).get()?.cursor);
    const columns = timelineEventColumns(TimelineEventRecordSchema.parse({ ...record, cursor }));
    const row = table === "timeline_events" ? columns : {
      cursor, id: columns.id, workflow: columns.workflow, run_id: columns.run_id, worker_id: columns.worker_id,
      occurred_at: columns.occurred_at, recorded_at: columns.recorded_at, retention_date: columns.retention_date,
      pinned: record.payload.kind === "debug" && record.payload.event.pinned === true ? 1 : 0, payload_json: columns.payload_json };
    database.prepare(`INSERT INTO ${table}(${Object.keys(row).join(",")}) VALUES(${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
    return { state: "queued" as const };
  };
  return { append, get: () => undefined } as unknown as TimelineRepository;
}

/** Debug entries between notes, pinned and not, as a schema-38 store held them in its timeline. */
function seed(repository: TimelineRepository) {
  const clock = manualClock(AT);
  const debug = createDebugEventWriter({ repository, clock, build: "test" });
  const notes = createNoteTimelineWriter({ repository, clock, pid: 1 });
  for (let index = 0; index < 6; index++) {
    debug.emit({ category: index % 2 === 0 ? "http" : "sse", phase: "settled", correlationId: `request-${String(index)}`, pinned: index === 3 },
      index === 4 ? { kind: "worker", workerId: WorkerIdSchema.parse("worker-1") } : undefined);
    notes.emitNote({ workflow: "person-lookup", address: { workerId: "worker-1", spanPath: "worker-1" }, level: "step", message: `step ${String(index)}` });
  }
}

/** Migration 39 alone: the later migrations drop both tables from the current store. */
function applyMigration39(database: DatabaseSync) {
  database.exec("BEGIN");
  for (const statement of DEBUG_EVENTS_MIGRATION.statements) database.exec(statement);
  database.exec("COMMIT");
}

/** The schema-38 timeline as stored, read without the current reader, which refuses a debug row there. */
const storedTimeline = (database: DatabaseSync) => database.prepare("SELECT payload_json FROM timeline_events ORDER BY cursor").all()
  .map(row => TimelineEventRecordSchema.parse(JSON.parse(z.object({ payload_json: z.string() }).parse(row).payload_json)));
const storedDebug = (database: DatabaseSync) => database.prepare("SELECT payload_json FROM debug_events ORDER BY cursor").all()
  .map(row => TimelineEventRecordSchema.parse(JSON.parse(z.object({ payload_json: z.string() }).parse(row).payload_json)));
const count = (database: DatabaseSync, sql: string) => z.object({ n: z.number() }).parse(database.prepare(`SELECT count(*) AS n FROM ${sql}`).get()).n;
const sequence = (database: DatabaseSync, table: string) => z.object({ seq: z.number() }).optional()
  .parse(database.prepare("SELECT seq FROM sqlite_sequence WHERE name=?").get(table))?.seq ?? 0;

describe("debug event migration 39", () => {
  it("is below the current schema 57 and adds only the debug table", () => {
    assert.equal(DEBUG_EVENTS_MIGRATION.version, 39);
    assert.equal(CURRENT_AUTHORITY_SCHEMA_VERSION, 57);
    assert.deepEqual(migrationTableNames(39).filter(table => !migrationTableNames(38).includes(table)), ["debug_events"]);
    assert.deepEqual(auditMigrationTableCoverage(), []);
  });

  it("moves every debug row out of the timeline with its cursor, leaving every other reader's rows and no change entries", () => {
    const database = predecessorStore();
    seed(predecessorLogs(database));
    restoreSchema38DebugEvents(database);
    const timeline = storedTimeline(database);
    const debug = timeline.filter(record => record.payload.kind === "debug");
    const others = timeline.filter(record => record.payload.kind !== "debug");
    assert.deepEqual([debug.length, others.length], [6, 6]);
    const changes = { entries: count(database, "authority_changes"), high: sequence(database, "authority_changes") };
    const timelineHigh = sequence(database, "timeline_events");

    applyMigration39(database);

    assert.equal(count(database, "debug_events"), debug.length);
    assert.equal(count(database, "timeline_events"), timeline.length - debug.length);
    assert.deepEqual(storedTimeline(database), others);
    assert.deepEqual(storedDebug(database), debug);
    assert.equal(count(database, "debug_events WHERE pinned=1"), 1);
    assert.equal(sequence(database, "timeline_events"), timelineHigh);
    assert.equal(sequence(database, "debug_events"), timelineHigh);
    // The move adds no change entry and drops the entries that named the moved rows.
    assert.equal(sequence(database, "authority_changes"), changes.high);
    assert.equal(count(database, "authority_changes"), changes.entries - debug.length);
    assert.equal(count(database, `authority_changes WHERE table_name='timeline_events'
      AND json_extract(row_key,'$[0]') IN (SELECT cursor FROM debug_events)`), 0);
    assert.deepEqual(database.prepare("PRAGMA foreign_key_check").all(), []);
  });

  it("continues debug cursors past every cursor the timeline issued, so a diagnostics cursor from before the upgrade resumes", () => {
    const database = predecessorStore();
    seed(predecessorLogs(database));
    restoreSchema38DebugEvents(database);
    // Retention already removed the newest debug entry, so the retained debug rows end below the timeline's high-water mark.
    database.exec("DELETE FROM timeline_events WHERE cursor=(SELECT MAX(cursor) FROM timeline_events WHERE kind='debug')");
    const issued = sequence(database, "timeline_events");
    assert.ok(Math.max(...storedTimeline(database).filter(record => record.payload.kind === "debug").map(record => record.cursor)) < issued);

    applyMigration39(database);

    assert.equal(sequence(database, "debug_events"), issued);
    const next = z.object({ cursor: z.number() }).parse(database.prepare(`INSERT INTO debug_events(id,workflow,run_id,worker_id,occurred_at,recorded_at,retention_date,pinned,payload_json)
      SELECT id||'-next',workflow,run_id,worker_id,occurred_at,recorded_at,retention_date,0,payload_json FROM debug_events LIMIT 1 RETURNING cursor`).get());
    assert.equal(next.cursor, issued + 1);
  });

  it("upgrades a stopped schema-38 store holding debug rows through the store upgrade into the dashboard log", async () => {
    const f = await storageRecoveryFixture(7);
    try {
      let debug: readonly unknown[];
      const database = new DatabaseSync(f.path);
      try {
        database.exec("PRAGMA foreign_keys=ON");
        for (const migration of SQLITE_MIGRATIONS) if (migration.version > 7 && migration.version <= PREDECESSOR) for (const statement of migration.statements) database.exec(statement);
        database.prepare("UPDATE database_states SET schema_version=?").run(PREDECESSOR);
        database.exec(`PRAGMA user_version=${String(PREDECESSOR)}`);
        seed(predecessorLogs(database));
        restoreSchema38DebugEvents(database);
        debug = storedTimeline(database).filter(record => record.payload.kind === "debug");
        assert.equal(debug.length, 6);
        assert.equal(inspectNativeAuthority(database, 38).schemaVersion, 38);
      } finally { database.close(); }
      const report = await f.run();
      assert.equal(report.state, "upgraded");
      assert.equal(report.fromSchemaVersion, 38);
      const upgraded = new DatabaseSync(f.path, { readOnly: true });
      try {
        assert.equal(inspectNativeAuthority(upgraded).schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
        assert.equal(count(upgraded, "sqlite_schema WHERE name IN ('timeline_events','debug_events')"), 0);
      } finally { upgraded.close(); }
      const reader = openDashboardLogReader(f.root, f.admission.profileBinding, 250);
      try { assert.deepEqual(reader.page({ limit: 1000 }), debug); } finally { reader.close(); }
    } finally { await f.dispose(); }
  });

  it("keeps debug entries immutable and the timeline's protected rows guarded after the move", () => {
    const database = predecessorStore();
    seed(predecessorLogs(database));
    assert.throws(() => database.exec("UPDATE debug_events SET payload_json=payload_json"), /debug-event-immutable/u);
    database.exec(`INSERT INTO timeline_events(id,workflow,run_id,worker_id,kind,occurred_at,recorded_at,retention_date,retention_class,payload_json)
      SELECT id||'-guard',workflow,run_id,worker_id,'note',occurred_at,recorded_at,retention_date,'protected',payload_json FROM timeline_events LIMIT 1`);
    assert.throws(() => database.exec("DELETE FROM timeline_events WHERE retention_class='protected'"), /protected-timeline-owner-deletion-required/u);
  });
});

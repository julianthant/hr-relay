import { DatabaseSync, StatementSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { loggedRunEvidence, pruneDebug, pruneTimeline, purgeDeletedRuns } from "../../../../src/backend/storage/sqlite/log-database-reconcile.js";
import { openLogDatabases, openTimelineLogReader, type Sidecar } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { openAuthorityHarness } from "../../../support/helpers/phase1f-executor-harness.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { readTimelineRecords } from "../../../../src/backend/storage/events/timeline-reader.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { createRunReadLaneReader } from "../../../../src/backend/runs/queries/item-attempt-history.js";
import { startLogWriter } from "../../../../src/backend/storage/events/log-writer.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { APP_VERSION, DESCRIPTOR_SET_HASH } from "../../../support/helpers/backend/dashboard-run-seeds.js";

it.each(["runtime reconcile", "writer thread replacement"])("keeps the live projection cursor valid across %s and orders a fresh projection at startup", async recovery => {
  const { database, path, stateRoot, clock, profile, dispose } = await openAuthorityHarness();
  const faults: Error[] = [];
  const threads: Worker[] = [];
  const start = () => startLogWriter({ statePath: path, root: stateRoot, onFault: error => faults.push(error),
    createWorker(entry, options) {
      const thread = new Worker(entry, options);
      threads.push(thread);
      return thread;
    },
  });
  const run = RunRecordSchema.parse(QUEUED_RUN);
  const { runId, workflow, traceId, attempt } = run.envelope;
  const project = () => {
    const reader = openTimelineLogReader(stateRoot, profile.admission.profileBinding, 250);
    const projection = createOperatorProjection({ database, stateRoot, clock, appVersion: APP_VERSION, descriptorSetHash: DESCRIPTOR_SET_HASH,
      ledger: createTransactionHistory(database.authority), reader: createRunReadLaneReader(database), descriptors: { resolve: () => undefined },
      timeline: { ...database.authority.timelineEvents, ...reader }, workerBaseline: "on-use" });
    return { projection, gates: () => projection.runFold(runId)?.openGates.map(entry => entry.gate), [Symbol.dispose]: () => reader.close() };
  };
  try {
    const writer = start();
    try {
      await writer.ready;
      const captured = captureLogs(database);
      try {
        database.authority.runs.enqueue(run);
        const emitter = createTimelineEmitter({ repository: database.authority.timelineEvents, clock });
        emitter.emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Run queued" }));
        for (const gate of ["earlier", "later"]) emitter.emit({ t: "gate.opened", ts: clock.now().toISOString(),
          runId, workflow, traceId, attempt, spanPath: traceId, gate });
      } finally { captured.unbind(); }
      expect(captured.mutations).toHaveLength(3);
      writer.publish(captured.mutations[0]);
      writer.publish(captured.mutations[2]);
      await writer.flush();
      using live = project();
      live.projection.ingestFromTimeline();
      expect(live.projection.logPosition()).toBe(2);
      expect(live.gates()).toEqual(["later"]);
      if (recovery === "runtime reconcile") await writer.reconcile();
      else {
        await threads[0].terminate();
        await writer.flush();
        expect(threads).toHaveLength(2);
      }
      live.projection.ingestFromTimeline();
      live.projection.ingestFromTimeline();
      expect(live.projection.logPosition()).toBe(3);
      expect(live.projection.logHealth().state).toBe("live");
      expect(live.gates()).toEqual(["later", "earlier"]);
    } finally { await writer.close(); }
    const restarted = start();
    try {
      await restarted.ready;
      using fresh = project();
      fresh.projection.rebuildFromTimeline();
      expect(fresh.projection.logPosition()).toBe(3);
      expect(fresh.projection.logHealth().state).toBe("live");
      expect(fresh.gates()).toEqual(["earlier", "later"]);
    } finally { await restarted.close(); }
    expect(faults).toEqual([]);
  } finally { await dispose(); }
});

it.each(["missing", "delayed"] as const)("restores Logs to run record order when attempt one is %s", async delivery => {
  const { database, path, stateRoot, clock, profile, dispose } = await openAuthorityHarness();
  const retry = RunRecordSchema.parse({
    ...QUEUED_RUN,
    envelope: { ...QUEUED_RUN.envelope, runId: "99999999-0009-4000-8000-999900000099", traceId: "pl-170002-9999", attempt: 2 },
  });
  try {
    const logs = openLogDatabases(path, stateRoot);
    try {
      logs.reconcile("startup");
      const captured = captureLogs(database);
      try {
        for (const run of [RunRecordSchema.parse(QUEUED_RUN), retry]) {
          database.withAuthorityTransaction(({ runs, timelineEvents }) => {
            expect(runs.enqueue(run).state).toBe("inserted");
            createTimelineEmitter({ repository: timelineEvents, clock }).emit(runQueuedSpanEvent({ run, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Run queued" }));
          });
        }
        const { workflow, runId, attempt, traceId } = retry.envelope;
        createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock }).emitNote({
          workflow, address: { runId, attempt, traceId, spanPath: traceId }, level: "step", message: "Retry started",
        });
      } finally { captured.unbind(); }
      const [first, second, note] = captured.timeline();
      const authority = readTimelineRecords(database.authority.timelineEvents);
      expect(authority).toEqual({ cursor: 2, records: [{ ...first, cursor: 1 }, { ...second, cursor: 2 }] });
      expect(logs.apply(captured.mutations.slice(1)).results).toEqual(["inserted", "inserted"]);
      if (delivery === "delayed") expect(logs.apply(captured.mutations.slice(0, 1)).results).toEqual(["inserted"]);
      const reader = openTimelineLogReader(stateRoot, profile.admission.profileBinding, 100);
      try {
        const delivered = [{ ...second, cursor: 1 }, { ...note, cursor: 2 }];
        if (delivery === "delayed") delivered.push({ ...first, cursor: 3 });
        expect(readTimelineRecords(reader).records).toEqual(delivered);
        logs.reconcile("startup");
        const expected = { cursor: 3, records: [...authority.records, { ...note, cursor: 3 }] };
        expect(readTimelineRecords(reader)).toEqual(expected);
        const revision = reader.revision();
        logs.reconcile("startup");
        expect(reader.revision()).toEqual(revision);
        expect(readTimelineRecords(reader)).toEqual(expected);
        expect(readTimelineRecords(database.authority.timelineEvents)).toEqual(authority);
      } finally { reader.close(); }
    } finally { logs.close(); }
  } finally { await dispose(); }
});

function log(db: DatabaseSync, table: Sidecar["table"]): Sidecar {
  db.exec(`CREATE TABLE ${table}(run_id, id, cursor, worker_id, workflow, payload_json, kind, retention_class, retention_date)`);
  if (table === "timeline_events") db.exec("CREATE TABLE expired_run_evidence(id TEXT PRIMARY KEY, run_id)");
  else db.exec("ALTER TABLE debug_events ADD COLUMN pinned");
  const unused = db.prepare("SELECT 1");
  return {
    db, table, removeRun: db.prepare(`DELETE FROM ${table} WHERE run_id=?`),
    read: vi.fn(), append: vi.fn(), byId: unused, clear: unused, position: unused, advance: unused,
  };
}

function remaining(db: DatabaseSync, table: string) {
  return db.prepare(`SELECT run_id FROM ${table} ORDER BY rowid`).all().map(row => row.run_id);
}

function membershipReads(state: DatabaseSync, logs: Sidecar[]) {
  const reads = [vi.spyOn(StatementSync.prototype, "get"), vi.spyOn(StatementSync.prototype, "all"), vi.spyOn(StatementSync.prototype, "iterate")];
  try {
    purgeDeletedRuns(state, logs);
    return reads.flatMap(read => read.mock.contexts.filter(statement => statement instanceof StatementSync && statement.sourceSQL.includes("deleted_runs"))).length;
  } finally {
    for (const read of reads) read.mockRestore();
  }
}

it.each([1, 1000])("checks tombstones once per nonempty log with %i retained runs", count => {
  using state = new DatabaseSync(":memory:");
  using timeline = new DatabaseSync(":memory:");
  using debug = new DatabaseSync(":memory:");
  const logs = [log(timeline, "timeline_events"), log(debug, "debug_events")];
  state.exec("CREATE TABLE deleted_runs(run_id TEXT PRIMARY KEY)");
  expect(membershipReads(state, logs)).toBe(0);
  const retained = Array.from({ length: count }, (_, index) => `run-${index}`);
  const insert = timeline.prepare("INSERT INTO timeline_events(run_id) VALUES(?)");
  for (const id of retained) insert.run(id);
  expect(membershipReads(state, logs)).toBe(1);
  timeline.exec("INSERT INTO timeline_events(run_id) VALUES('both'), ('both'), (NULL), ('007'), ('7')");
  timeline.exec("INSERT INTO expired_run_evidence(run_id) VALUES('expired'), ('both'), ('keep')");
  debug.exec("INSERT INTO debug_events(run_id) VALUES('both'), ('debug-only'), ('keep')");
  state.exec("INSERT INTO deleted_runs VALUES('both'), ('expired'), ('debug-only'), ('absent'), ('007')");
  expect(membershipReads(state, logs)).toBe(2);
  expect(remaining(timeline, "timeline_events")).toEqual([...retained, null, "7"]);
  expect(remaining(timeline, "expired_run_evidence")).toEqual(["keep"]);
  expect(remaining(debug, "debug_events")).toEqual(["keep"]);
});

it("rejects malformed IDs before deleting any rows from the log", () => {
  using state = new DatabaseSync(":memory:");
  using timeline = new DatabaseSync(":memory:");
  const sidecar = log(timeline, "timeline_events");
  state.exec("CREATE TABLE deleted_runs(run_id TEXT PRIMARY KEY); INSERT INTO deleted_runs VALUES('gone')");
  timeline.exec("INSERT INTO timeline_events(run_id) VALUES('gone'); INSERT INTO expired_run_evidence(run_id) VALUES(42)");
  expect(() => purgeDeletedRuns(state, [sidecar])).toThrow(ZodError);
  expect(remaining(timeline, "timeline_events")).toEqual(["gone"]);
  expect(state.isTransaction).toBe(false);
});

it("rolls back timeline removal when the expired evidence purge fails", () => {
  using state = new DatabaseSync(":memory:");
  using timeline = new DatabaseSync(":memory:");
  const sidecar = log(timeline, "timeline_events");
  state.exec("CREATE TABLE deleted_runs(run_id TEXT PRIMARY KEY); INSERT INTO deleted_runs VALUES('gone')");
  timeline.exec("INSERT INTO timeline_events(run_id) VALUES('gone'); INSERT INTO expired_run_evidence(run_id) VALUES('gone')");
  timeline.exec("CREATE TRIGGER refuse BEFORE DELETE ON expired_run_evidence BEGIN SELECT RAISE(ABORT, 'purge-refused'); END");
  expect(() => purgeDeletedRuns(state, [sidecar])).toThrow("purge-refused");
  expect(remaining(timeline, "timeline_events")).toEqual(["gone"]);
  expect(remaining(timeline, "expired_run_evidence")).toEqual(["gone"]);
  expect(state.isTransaction).toBe(false);
  expect(timeline.isTransaction).toBe(false);
});

it("replays retained evidence and excludes expired evidence, deleted runs and confirmations", async () => {
  const { database, clock, path, dispose } = await openAuthorityHarness();
  try {
    database.authority.runs.enqueue(QUEUED_RUN);
    const { runId, workflow, traceId, attempt } = QUEUED_RUN.envelope;
    const repository = database.authority.timelineEvents;
    createTimelineEmitter({ repository, clock }).emit({ t: "gate.opened", ts: clock.now().toISOString(),
      runId, workflow, traceId, attempt, spanPath: traceId, gate: "synthetic-gate" });
    using source = new DatabaseSync(path, { readOnly: true });
    using state = new DatabaseSync(":memory:");
    using timeline = new DatabaseSync(":memory:");
    const sidecar = log(timeline, "timeline_events");
    const row = source.prepare("SELECT * FROM run_evidence WHERE kind='gate.opened'").get();
    if (typeof row?.id !== "string") throw new Error("missing gate evidence");
    state.exec("CREATE TABLE deleted_runs(run_id TEXT PRIMARY KEY)");
    state.exec(`CREATE TABLE run_evidence(${Object.keys(row).join(",")})`);
    state.prepare(`INSERT INTO run_evidence VALUES(${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
    state.exec("INSERT INTO run_evidence(kind) VALUES('operation-confirmed')");
    const ids = () => Array.from(loggedRunEvidence(state, sidecar), event => event.eventId);
    expect(ids()).toEqual([row.id]);
    timeline.prepare("INSERT INTO expired_run_evidence(id) VALUES(?)").run(row.id);
    expect(ids()).toEqual([]);
    timeline.exec("DELETE FROM expired_run_evidence");
    state.prepare("INSERT INTO deleted_runs VALUES(?)").run(runId);
    expect(ids()).toEqual([]);
  } finally {
    await dispose();
  }
});

function terminalOwners(state: DatabaseSync, ids: string[]) {
  state.exec("CREATE TABLE runs(id, state, lifecycle_json)");
  const insert = state.prepare(`INSERT INTO runs VALUES(?, 'terminal', '{"lifecycle":{"state":"terminal"}}')`);
  for (const id of ids) insert.run(id);
}

it("keeps both span boundaries until the later boundary expires", () => {
  using state = new DatabaseSync(":memory:");
  using timeline = new DatabaseSync(":memory:");
  const sidecar = log(timeline, "timeline_events");
  terminalOwners(state, ["a", "b"]);
  timeline.exec(`CREATE TABLE log_position(id, history_through);
    INSERT INTO log_position VALUES(1, 0);
    INSERT INTO timeline_events VALUES
      ('a', 1, 1, NULL, 'fixture', '{}', 'span.started', 'ordinary', '2026-01-01'),
      ('b', 2, 2, NULL, 'fixture', '{}', 'span.started', 'ordinary', '2026-01-01'),
      ('a', 3, 3, NULL, 'fixture', '{}', 'span.ended', 'ordinary', '2026-01-02'),
      ('b', 4, 4, NULL, 'fixture', '{}', 'span.ended', 'ordinary', '2026-01-01')`);
  pruneTimeline(state, sidecar, "2026-01-02");
  expect(remaining(timeline, "timeline_events")).toEqual(["a", "a"]);
  pruneTimeline(state, sidecar, "2026-01-03");
  expect(remaining(timeline, "timeline_events")).toEqual([]);
});

it("keeps an SSE start and its settle until the later date expires", () => {
  using state = new DatabaseSync(":memory:");
  using dashboard = new DatabaseSync(":memory:");
  const sidecar = log(dashboard, "debug_events");
  terminalOwners(state, ["start", "settle"]);
  const insert = dashboard.prepare("INSERT INTO debug_events(run_id, cursor, payload_json, retention_date, pinned) VALUES(?, ?, ?, ?, 0)");
  const payload = (phase: string) => JSON.stringify({ scope: "fixture", payload: { event: { category: "sse", phase, correlationId: "stream" } } });
  insert.run("start", 1, payload("started"), "2026-01-01");
  insert.run("settle", 2, payload("settled"), "2026-01-02");
  pruneDebug(state, sidecar, "2026-01-02");
  expect(remaining(dashboard, "debug_events")).toEqual(["start", "settle"]);
  pruneDebug(state, sidecar, "2026-01-03");
  expect(remaining(dashboard, "debug_events")).toEqual([]);
});

it("keeps expired events without a proven terminal owner and pinned events with one", () => {
  using state = new DatabaseSync(":memory:");
  using dashboard = new DatabaseSync(":memory:");
  const sidecar = log(dashboard, "debug_events");
  terminalOwners(state, ["done"]);
  state.exec(`INSERT INTO runs VALUES('unknown', NULL, '{}'), ('queued', 'queued', '{}'), ('conflict', 'terminal', '{"lifecycle":{"state":"queued"}}')`);
  dashboard.exec(`INSERT INTO debug_events(run_id, cursor, payload_json, retention_date, pinned) VALUES
    ('missing', 1, '{}', '2026-01-01', 0), ('unknown', 2, '{}', '2026-01-01', 0),
    ('queued', 3, '{}', '2026-01-01', 0), ('done', 4, '{}', '2026-01-01', 1), ('done', 5, '{}', '2026-01-01', 0),
    ('conflict', 6, '{}', '2026-01-01', 0)`);
  pruneDebug(state, sidecar, "2026-01-02");
  expect(dashboard.prepare("SELECT cursor FROM debug_events ORDER BY cursor").all().map(row => row.cursor)).toEqual([1, 2, 3, 4, 6]);
});

it.each([1, 1000])("reads only the expired owner by key with %i unrelated terminal runs", count => {
  using state = new DatabaseSync(":memory:");
  using timeline = new DatabaseSync(":memory:");
  using debug = new DatabaseSync(":memory:");
  const notes = log(timeline, "timeline_events");
  const events = log(debug, "debug_events");
  const reads: string[] = [];
  state.function("lifecycle", key => {
    reads.push(String(key));
    return '{"lifecycle":{"state":"terminal"}}';
  });
  state.exec(`CREATE TABLE owners(id TEXT PRIMARY KEY);
    CREATE VIEW runs AS SELECT id, 'terminal' AS state, lifecycle(id) AS lifecycle_json FROM owners;
    INSERT INTO owners VALUES('expired'), ('recent'), ('pinned'), ('protected')`);
  const insert = state.prepare("INSERT INTO owners VALUES(?)");
  for (let index = 0; index < count; index++) insert.run(`history-${index}`);
  timeline.exec("CREATE TABLE log_position(id, history_through); INSERT INTO log_position VALUES(1, 0)");
  const prune = () => {
    pruneTimeline(state, notes, "2026-01-02");
    pruneDebug(state, events, "2026-01-02");
  };
  const prepare = vi.spyOn(state, "prepare");
  try {
    prune();
    expect(prepare).not.toHaveBeenCalled();
    timeline.exec(`INSERT INTO timeline_events VALUES
      ('expired', 1, 1, NULL, 'fixture', '{}', 'note', 'ordinary', '2026-01-01'),
      ('protected', 2, 2, NULL, 'fixture', '{}', 'gate.resolved', 'ordinary', '2026-01-01'),
      ('recent', 3, 3, NULL, 'fixture', '{}', 'note', 'ordinary', '2026-01-02')`);
    debug.exec(`INSERT INTO debug_events(run_id, cursor, payload_json, retention_date, pinned) VALUES
      ('expired', 1, '{}', '2026-01-01', 0), ('expired', 2, '{}', '2026-01-01', 0),
      ('pinned', 3, '{}', '2026-01-01', 1), ('recent', 4, '{}', '2026-01-02', 0)`);
    prune();
    expect(reads).toEqual(["expired", "expired"]);
    expect(remaining(timeline, "timeline_events")).toEqual(["protected", "recent"]);
    expect(remaining(debug, "debug_events")).toEqual(["pinned", "recent"]);
    const statements = prepare.mock.calls.map(([sql]) => sql).filter(sql => sql.includes("main.runs"));
    expect(statements).toHaveLength(2);
    state.exec("DROP VIEW runs; CREATE TABLE runs(id TEXT PRIMARY KEY, state TEXT, lifecycle_json TEXT)");
    for (const sql of statements) {
      const plan = state.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => row.detail);
      expect(plan).toContainEqual(expect.stringMatching(/SEARCH (?:main\.)?runs USING INDEX sqlite_autoindex_runs_1 \(id=\?\)/u));
    }
  } finally { prepare.mockRestore(); }
});

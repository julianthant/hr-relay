import { DatabaseSync, StatementSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { purgeDeletedRuns } from "../../../../src/backend/storage/sqlite/log-database-reconcile.js";
import type { Sidecar } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";

function log(db: DatabaseSync, table: Sidecar["table"]): Sidecar {
  db.exec(`CREATE TABLE ${table}(run_id)`);
  if (table === "timeline_events") db.exec("CREATE TABLE expired_run_evidence(run_id)");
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
  const insert = timeline.prepare("INSERT INTO timeline_events VALUES(?)");
  for (const id of retained) insert.run(id);
  expect(membershipReads(state, logs)).toBe(1);
  timeline.exec("INSERT INTO timeline_events VALUES('both'), ('both'), (NULL)");
  timeline.exec("INSERT INTO expired_run_evidence VALUES('expired'), ('both'), ('keep')");
  debug.exec("INSERT INTO debug_events VALUES('both'), ('debug-only'), ('keep')");
  state.exec("INSERT INTO deleted_runs VALUES('both'), ('expired'), ('debug-only'), ('absent')");
  expect(membershipReads(state, logs)).toBe(2);
  expect(remaining(timeline, "timeline_events")).toEqual([...retained, null]);
  expect(remaining(timeline, "expired_run_evidence")).toEqual(["keep"]);
  expect(remaining(debug, "debug_events")).toEqual(["keep"]);
});

it("rejects malformed IDs before deleting any rows from the log", () => {
  using state = new DatabaseSync(":memory:");
  using timeline = new DatabaseSync(":memory:");
  const sidecar = log(timeline, "timeline_events");
  state.exec("CREATE TABLE deleted_runs(run_id TEXT PRIMARY KEY); INSERT INTO deleted_runs VALUES('gone')");
  timeline.exec("INSERT INTO timeline_events VALUES('gone'); INSERT INTO expired_run_evidence VALUES(42)");
  expect(() => purgeDeletedRuns(state, [sidecar])).toThrow(ZodError);
  expect(remaining(timeline, "timeline_events")).toEqual(["gone"]);
  expect(state.isTransaction).toBe(false);
});

it("rolls back timeline removal when the expired evidence purge fails", () => {
  using state = new DatabaseSync(":memory:");
  using timeline = new DatabaseSync(":memory:");
  const sidecar = log(timeline, "timeline_events");
  state.exec("CREATE TABLE deleted_runs(run_id TEXT PRIMARY KEY); INSERT INTO deleted_runs VALUES('gone')");
  timeline.exec("INSERT INTO timeline_events VALUES('gone'); INSERT INTO expired_run_evidence VALUES('gone')");
  timeline.exec("CREATE TRIGGER refuse BEFORE DELETE ON expired_run_evidence BEGIN SELECT RAISE(ABORT, 'purge-refused'); END");
  expect(() => purgeDeletedRuns(state, [sidecar])).toThrow("purge-refused");
  expect(remaining(timeline, "timeline_events")).toEqual(["gone"]);
  expect(remaining(timeline, "expired_run_evidence")).toEqual(["gone"]);
  expect(state.isTransaction).toBe(false);
  expect(timeline.isTransaction).toBe(false);
});

import assert from "node:assert/strict";
import { constants, DatabaseSync, type SQLInputValue, StatementSync } from "node:sqlite";
import { vi } from "vitest";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { inspectOpenDatabase } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import * as storedRows from "../../../../src/backend/storage/sqlite/authority-stored-rows.js";
import * as runRows from "../../../../src/backend/storage/sqlite/run-record-row.js";
import type { RowValidations } from "../../../support/helpers/backend/sqlite-row-validations.js";
import { pageBudget } from "../../../support/helpers/backend/sqlite-page-budget.js";
import { startupBudget, startupValidations } from "./query-plan-audit-startup.js";
import { addCount, countStatement, emptyCounts, jsonColumns } from "../../../support/helpers/backend/sqlite-read-counts.js";
import * as commands from "../../../../src/backend/storage/sqlite/command-record-row.js";
import * as records from "../../../../src/backend/storage/sqlite/native-record-row.js";
import { countExecutions, createReadPreparer, observeIndirectReads } from "../../../support/helpers/backend/sqlite-read-audit.js";
import { boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import type { trustWorld } from "../../../support/helpers/backend/trust-authority-fixture.js";

export function reopenForAudit(fixture: Awaited<ReturnType<typeof trustWorld>>) {
  const { admission, path } = fixture.profile;
  return AuthorityDatabase.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "query-budget" },
    fixture.world.clock, undefined, undefined, undefined, boundProfileCredentials(admission));
}

type Read = {
  sql: string;
  tables: ReadonlyMap<string, number>;
  invariant: boolean;
  lookups: () => number;
  executions: () => number;
  prepared: boolean;
};

function namedBindings(value: SQLInputValue | Record<string, SQLInputValue>): value is Record<string, SQLInputValue> {
  return value !== null && typeof value === "object" && !ArrayBuffer.isView(value);
}

function observeExecutions(repeat: boolean) {
  const get = vi.spyOn(StatementSync.prototype, "get");
  const readers = [get, vi.spyOn(StatementSync.prototype, "all"), vi.spyOn(StatementSync.prototype, "iterate"),
    vi.spyOn(StatementSync.prototype, "run")];
  const wrapped: StatementSync[] = [];
  return {
    readers,
    track(database: DatabaseSync, sql: string, statement: StatementSync) {
      if (repeat) {
        const execute = statement.all.bind(statement);
        let called = false;
        statement.all = (first?: SQLInputValue | Record<string, SQLInputValue>, ...rest: SQLInputValue[]) => {
          const fresh = called ? database.prepare(sql) : undefined;
          called = true;
          const read = fresh ? fresh.all.bind(fresh) : execute;
          if (first !== undefined && namedBindings(first)) return read(first, ...rest);
          return first === undefined ? read() : read(first, ...rest);
        };
        wrapped.push(statement);
      }
      return { lookups: () => get.mock.contexts.filter(receiver => receiver === statement).length,
        executions: () => readers.reduce((sum, reader) => sum + reader.mock.contexts.filter(receiver => receiver === statement).length, 0) };
    },
    restore() {
      for (const statement of wrapped) Reflect.deleteProperty(statement, "all");
      for (const reader of readers) reader.mockRestore();
    },
  };
}

type StartupFault = { coverage?: boolean; scan?: string; name?: string; replace?: string; sql: string };

function observeRowDecodes(decodeRunRow = false) {
  const decoded = vi.spyOn(JSON, "parse");
  const columns = jsonColumns(decoded.mock.calls);
  const run = runRows.runRecordFromRow, ordinary = records.nativeOrdinaryRecordFromRow;
  const commandRow = commands.commandFromRow;
  const command = vi.spyOn(commands, "commandFromRow").mockImplementation((row, validate) =>
    columns.decode(row, () => commandRow(row, validate)));
  const runs = vi.spyOn(runRows, "runRecordFromRow").mockImplementation(row => {
    if (decodeRunRow) {
      const copy: unknown = JSON.parse(JSON.stringify(row));
      assert.ok(copy && typeof copy === "object");
      decodeRunRow = false;
    }
    return columns.decode(row, () => run(row));
  });
  const decode = vi.spyOn(records, "nativeOrdinaryRecordFromRow").mockImplementation((table, row, version) => {
    return columns.decode(row, () => ordinary(table, row, version));
  });
  return {
    decoded, decode, columns,
    restore() { command.mockRestore(); decode.mockRestore(); runs.mockRestore(); decoded.mockRestore(); },
  };
}

function startupChecks(reads: readonly Read[], decode: ReturnType<typeof observeRowDecodes>["decode"]) {
  return {
    count(name: string, include: (tables: ReadonlyMap<string, number>) => boolean = () => true) {
      const matches = reads.filter(read => !read.invariant && read.tables.has(name) && include(read.tables));
      return { prepares: matches.filter(read => read.prepared).length, queries: matches.reduce((sum, read) => sum + read.executions(), 0),
        decoded: decode.mock.calls.filter(([table]) => table === name).length };
    },
    checkScan(table: string, expected: number) {
      const scans = reads.filter(read => !read.invariant && read.tables.has(table)
        && !read.tables.has("ocr_review_revisions") && read.lookups() === 0);
      assert.deepEqual(scans.map(read => read.executions()), [1], table + " scan budget");
      assert.equal(scans[0].tables.get(table), expected, table + " scan reads");
    },
    checkInvariants(table: string, expected: number[]) {
      const matches = reads.filter(read => read.invariant && read.tables.has(table));
      assert.deepEqual(matches.map(read => read.tables.get(table)), expected, table + " invariant budget");
      for (const read of matches) assert.equal(read.executions(), 1, table + " invariant executions");
    },
  };
}

function countReads(reads: readonly Read[], rows: ReturnType<typeof observeRowDecodes>, schemas: ReturnType<typeof emptyCounts>,
  executions: ReturnType<typeof observeExecutions>) {
  const result = emptyCounts();
  for (const read of reads) countStatement(result, read.sql, read.tables, read.prepared ? 0 : 1);
  countExecutions(result.executions, executions.readers, StatementSync);
  result.json = rows.columns.counts();
  result.parse = schemas.parse;
  result.safeParse = schemas.safeParse;
  return result;
}

function observeReads(validations: RowValidations, repeat = false, fault?: StartupFault, decodeRunRow = false) {
  const prepareRead = createReadPreparer({ DatabaseSync, constants });
  const reads: Read[] = [];
  const rows = observeRowDecodes(decodeRunRow);
  const schemas = emptyCounts();
  const executions = observeExecutions(repeat);
  const target = fault?.replace && storedRows.invariantQueries().find(query => query.name === fault.replace);
  if (fault?.replace) assert.ok(target);
  let invariant = false;
  const tags = observeIndirectReads({ DatabaseSync, constants }, prepareRead, ({ sql, tables }) => {
    reads.push({ sql, tables, invariant, prepared: false, lookups: () => 0, executions: () => 1 });
  });
  const validate = storedRows.invariantViolations;
  const validation = vi.spyOn(storedRows, "invariantViolations").mockImplementation((database, scope) => {
    invariant = true;
    try {
      const violations = validate(database, scope);
      if (fault?.name) database.prepare(fault.sql).get();
      return violations;
    } finally { invariant = false; }
  });
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, sql: string) {
    if (fault?.coverage && sql.includes("FROM runs r LEFT JOIN run_search s")) sql = sql.replace(" LIMIT 1", fault.sql + " LIMIT 1");
    const injected = fault?.scan && sql === `SELECT * FROM ${fault.scan} ORDER BY id`
      ? sql.replace(" ORDER BY", fault.sql + " ORDER BY")
      : invariant && target && fault && sql === target.sql ? sql + fault.sql : sql;
    const { statement, tables } = prepareRead(this, injected);
    reads.push({ sql: injected, tables, ...executions.track(this, injected, statement), invariant, prepared: true });
    return statement;
  });
  validations.start(schemas);
  return {
    ...rows, counts: () => countReads(reads, rows, schemas, executions),
    ...startupChecks(reads, rows.decode),
    restore() {
      spy.mockRestore();
      validations.stop();
      validation.mockRestore();
      rows.restore();
      tags.restore();
      executions.restore();
    },
  };
}

function checkStartupBudget(observed: ReturnType<typeof observeReads>, rows: number, ready: boolean) {
  const indexed = ready ? rows : 0;
  observed.checkInvariants("runs", [1, 10, 31, 15, 5, 2, 7, 13, 1, 3, 7]);
  observed.checkInvariants("run_failures", [7, 2, 4, 4]);
  observed.checkInvariants("run_receipts", []);
  observed.checkScan("runs", 28);
  observed.checkScan("run_failures", 8);
  observed.checkScan("run_receipts", 10);
  assert.equal(observed.count("run_failures", tables => tables.get("run_failures") === 2).queries, indexed, "search failure");
  const coverage = observed.count("runs", tables => tables.has("run_search")).queries;
  const ocr = observed.count("runs", tables => tables.has("ocr_review_revisions")).queries;
  assert.equal(coverage, ready ? 2 : 0);
  assert.ok(ocr <= indexed);
  assert.equal(observed.count("run_receipts", tables => tables.has("runs")).queries, indexed);
  assert.equal(observed.count("runs").queries, 1 + rows * 2 + indexed * 2 + coverage + ocr, "runs scan budget");
  assert.equal(observed.count("run_failures").queries, 1 + rows + indexed, "run_failures scan budget");
  assert.equal(observed.count("run_receipts").queries, 1 + indexed, "run_receipts scan budget");
}

function startupColumns(raw: DatabaseSync, ready: boolean) {
  const fixed = (sql: string, counts: Record<string, number>) => raw.prepare(sql).all().map(row => ({ row, counts }));
  const settings = fixed("SELECT payload_json FROM settings", { payload_json: 2 });
  const snapshots = fixed("SELECT payload_json FROM settings_snapshots", { payload_json: 3 });
  const commands = raw.prepare("SELECT family, request_json FROM commands").all().map(row => ({
    row, counts: { request_json: row.family === "settings-initialization" ? 4 : 2 },
  }));
  const auditPayloads = fixed(`SELECT outcome_json FROM commands WHERE outcome_json IS NOT NULL
    UNION SELECT payload_json FROM command_audits`, { outcome_json: 1 });
  const facts = raw.prepare("SELECT kind, payload_json FROM run_state_facts").all().map(row => ({
    row, counts: { payload_json: ready && row.kind === "admitted" ? 2 : 1 },
  }));
  const search = ready ? raw.prepare("SELECT * FROM run_search").all().map(row => ({
    row, counts: { metadata_json: 2, systems_json: 2, declaration_json: row.declaration_json === null ? 0 : 3,
      actor_source_json: row.actor_source_json === null ? 0 : 3 },
  })) : [];
  return [
    ...settings, ...snapshots, ...commands, ...auditPayloads, ...facts, ...search,
    ...fixed("SELECT payload_json FROM database_upgrades", { payload_json: 1 }),
    ...fixed("SELECT payload_json FROM worker_pools", { payload_json: 1 }),
    ...fixed("SELECT payload_json FROM run_evidence", { payload_json: 1 }),
    ...fixed("SELECT payload_json, terminal_run_json FROM run_results", { payload_json: 1, terminal_run_json: 2 }),
    ...fixed("SELECT payload_json, publications_json FROM notifications", { payload_json: 2, publications_json: 2 }),
    ...fixed("SELECT payload_json FROM notification_states", { payload_json: 2 }),
  ];
}

function fixtureBudget(raw: DatabaseSync, rows: number, ready: boolean) {
  const count = (table: string) => raw.prepare(`SELECT 1 FROM ${table}`).all().length;
  const audits = count("command_audits"), notifications = count("notifications"), health = count("notification_states");
  const native = audits + notifications + health + count("database_upgrades") + count("settings_snapshots") + count("worker_pools");
  const expected = startupBudget(rows, ready, audits);
  const schemas = startupValidations({ rows, indexed: ready ? rows : 0, commands: count("commands"), audits, native,
    objects: count("sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%'"),
    tables: count("sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'"),
    slots: count("worker_slots"), facts: count("run_state_facts"), notifications, health, evidence: count("run_evidence"),
    indexedAdmissions: ready ? count("run_state_facts WHERE kind='admitted'") : 0 });
  return { ...expected, ...schemas };
}

function plantExtra(raw: DatabaseSync, extra: StartupFault | "decode-run-row" | ((raw: DatabaseSync) => void) | undefined) {
  if (typeof extra === "function") extra(raw);
  else if (typeof extra === "object" && !extra.name && !extra.replace && !extra.scan && !extra.coverage) raw.prepare(extra.sql).all();
}

export function auditStartupReads(validations: RowValidations, path: string, rows: number, extra?: StartupFault | "decode-run-row" | ((raw: DatabaseSync) => void)) {
  using raw = new DatabaseSync(path, { readOnly: true });
  raw.exec("BEGIN");
  const ready = raw.prepare("SELECT search_state FROM database_states WHERE id=1").get()?.search_state === "ready";
  const stored = raw.prepare(`SELECT runs.envelope_json, runs.lifecycle_json, f.payload_json, f.resolution_json, r.payload_json AS receipt_json
    FROM runs JOIN run_failures f ON runs.id=f.run_id JOIN run_receipts r ON runs.id=r.run_id`).all();
  assert.equal(stored.length, rows);
  const columns = startupColumns(raw, ready), expected = fixtureBudget(raw, rows, ready);
  const observed = observeReads(validations, false, typeof extra === "object" ? extra : undefined, extra === "decode-run-row");
  const { decoded } = observed;
  for (const { row, counts } of columns) {
    observed.columns.register(row);
    for (const [column, count] of Object.entries(counts)) addCount(expected.json, column, count);
  }
  addCount(expected.json, "envelope_json", rows * (ready ? 4 : 3));
  addCount(expected.json, "lifecycle_json", rows * (ready ? 4 : 3));
  addCount(expected.json, "payload_json", rows * (ready ? 4 : 3));
  addCount(expected.json, "resolution_json", rows * 2);
  try {
    assert.equal(inspectOpenDatabase(raw, false, false).quickCheck, "ok");
    plantExtra(raw, extra);
    checkStartupBudget(observed, rows, ready);
    assert.deepEqual(observed.counts(), expected, "startup counters");
    for (const row of stored) {
      assert.equal(decoded.mock.calls.filter(([text]) => text === row.lifecycle_json).length, ready ? 4 : 3, "run and owner decodes");
      assert.equal(decoded.mock.calls.filter(([text]) => text === row.payload_json).length, ready ? 3 : 2, "failure and owner decodes");
    }
    assert.equal(observed.count("run_failures").decoded, rows * 2, "stored and terminal failure validation");
    assert.equal(observed.count("run_receipts").decoded, rows, "one receipt decode per stored settlement");
  } finally { observed.restore(); }
}

export function auditBatchReads(validations: RowValidations, database: AuthorityDatabase, pages: readonly string[][], options: { repeat?: boolean; extra?: () => void } = {}) {
  const { failures, evidenceReceipts } = database.authority;
  const expected = pages.map(ids => ({
    failures: new Map(ids.map(id => [id, failures.listByRun(id)])),
    receipts: new Map(ids.map(id => [id, evidenceReceipts.findByRun(id)])),
  }));
  const { repeat, extra } = options;
  const observed = observeReads(validations, repeat);
  let queries = 0, decoded = 0;
  try {
    for (const [index, ids] of pages.entries()) {
      assert.deepEqual(failures.listByRuns(ids), expected[index].failures);
      assert.deepEqual(evidenceReceipts.findByRuns(ids), expected[index].receipts);
      if (ids.length > 0) { queries++; extra?.(); }
      decoded += ids.length;
      const outcomes = observed.count("run_failures"), receipts = observed.count("run_receipts");
      for (const [table, count] of [["run_failures", outcomes], ["run_receipts", receipts]] as const) {
        assert.deepEqual({ queries: count.queries, decoded: count.decoded }, { queries, decoded }, table + " page budget");
      }
      assert.deepEqual(observed.count("run_results", tables => !tables.has("run_receipts")), { prepares: decoded, queries: decoded, decoded: 0 });
      assert.equal(observed.count("runs").queries, queries);
      assert.equal(observed.count("run_results").queries, queries + decoded);
      for (const [table] of observed.decode.mock.calls) {
        assert.ok(table === "run_failures" || table === "run_receipts", "unexpected batch row decoder");
      }
      const prepares = Math.min(queries, 1);
      assert.ok(outcomes.prepares === prepares && receipts.prepares === prepares,
        `expected one prepare per connection, got failures=${String(outcomes.prepares)} receipts=${String(receipts.prepares)}`);
      assert.deepEqual(observed.counts(), pageBudget(queries, decoded), "page counters");
    }
  } finally { observed.restore(); }
}

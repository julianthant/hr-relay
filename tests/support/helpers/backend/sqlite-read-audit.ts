import assert from "node:assert/strict";
import type { constants, DatabaseSync, StatementSync, SQLTagStore } from "node:sqlite";
import { vi } from "vitest";
import type { RowValidations } from "./sqlite-row-validations.js";
import { pageBudget } from "./sqlite-page-budget.js";
import { addCount, countStatement, emptyCounts, jsonColumns, statementKey } from "./sqlite-read-counts.js";

type SQLite = { constants: typeof constants; DatabaseSync: typeof DatabaseSync; StatementSync: typeof StatementSync };

function withReadTables<T>(database: DatabaseSync, constants: SQLite["constants"], execute: () => T) {
  const tables = new Map<string, number>();
  database.setAuthorizer((action, table) => {
    if (action === constants.SQLITE_READ && table !== null) tables.set(table, (tables.get(table) ?? 0) + 1);
    return constants.SQLITE_OK;
  });
  try { return { statement: execute(), tables }; }
  finally { database.setAuthorizer(null); }
}

export function createReadPreparer({ DatabaseSync, constants }: Pick<SQLite, "DatabaseSync" | "constants">) {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const prepare = DatabaseSync.prototype.prepare;
  return (database: DatabaseSync, sql: string) => withReadTables(database, constants, () => prepare.call(database, sql));
}

function observeReceiptStatements(sqlite: SQLite) {
  const { DatabaseSync, StatementSync } = sqlite;
  const prepareRead = createReadPreparer(sqlite);
  const tags = observeIndirectReads(sqlite, prepareRead);
  const decoded = vi.spyOn(JSON, "parse");
  const counts = emptyCounts();
  const results = new Set<unknown>();
  const receipts = new Set<unknown>();
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, sql: string) {
    const { statement, tables } = prepareRead(this, sql);
    countStatement(counts, sql, tables, 0);
    if (tables.has("run_receipts")) receipts.add(statement);
    if (tables.has("run_results")) results.add(statement);
    return statement;
  });
  const all = vi.spyOn(StatementSync.prototype, "all");
  const get = vi.spyOn(StatementSync.prototype, "get");
  const iterate = vi.spyOn(StatementSync.prototype, "iterate");
  const run = vi.spyOn(StatementSync.prototype, "run");
  return { counts, tags, decoded, results, receipts, spy, all, get, iterate, run };
}

export function observeReceiptReads(sqlite: SQLite, validations: RowValidations) {
  const { StatementSync } = sqlite;
  const { counts, tags, decoded, results, receipts, spy, all, get, iterate, run } = observeReceiptStatements(sqlite);
  validations.start(counts);
  return {
    check(runId: string, version: number) {
      for (const { tables } of tags.reads) {
        assert.ok(!tables.has("run_results") && !tables.has("run_receipts"), "tagged settlement read");
      }
      const receiptCalls = [all, get, iterate, run].flatMap(reader => reader.mock.contexts.filter(statement => receipts.has(statement)));
      assert.equal(receiptCalls.length, 1, "receipt executions");
      const [receiptQuery] = receiptCalls;
      assert.ok(receiptQuery instanceof StatementSync);
      assert.ok(!run.mock.contexts.some(statement => results.has(statement)));
      assert.equal(results.size, 3, "receipt join, prior probe and versioned settlement");
      const calls = all.mock.contexts.flatMap((statement, index) => results.has(statement) ? [index] : []);
      assert.equal(calls.length, 2);
      assert.equal(all.mock.contexts[calls[0]], receiptQuery);
      assert.deepEqual(all.mock.calls[calls[0]], [JSON.stringify([runId])]);
      assert.deepEqual(all.mock.calls[calls[1]], [runId, version]);
      const probe = get.mock.calls.filter((_, index) => results.has(get.mock.contexts[index]));
      assert.deepEqual(probe, [[runId, version]]);
      assert.ok(!iterate.mock.contexts.some(statement => results.has(statement)));
      const result = all.mock.results[calls[1]];
      assert.ok(result.type === "return" && result.value.length === 1);
      const snapshot = result.value[0].terminal_run_json;
      assert.equal(typeof snapshot, "string");
      assert.equal(decoded.mock.calls.filter(([text]) => text === snapshot).length, 1, "one terminal snapshot decode");
      const batch = all.mock.results[calls[0]];
      assert.ok(batch.type === "return" && batch.value.length === 1);
      const columns = jsonColumns(decoded.mock.calls);
      columns.register(batch.value[0]);
      columns.register(result.value[0]);
      const actual = { ...counts, json: columns.counts(), executions: {} };
      countExecutions(actual.executions, [all, get, iterate, run], StatementSync);
      for (const tag of tags.reads) countStatement(actual, tag.sql, tag.tables, 1);
      assert.deepEqual(actual, pageBudget(1, 1, true), "refreshed receipt counters");
      return receiptQuery;
    },
    restore() {
      validations.stop();
      tags.restore();
      for (const mock of [spy, all, get, iterate, run, decoded]) mock.mockRestore();
    },
  };
}

function isTagPrototype(value: unknown): value is SQLTagStore {
  return typeof value === "object" && value !== null && ["all", "get", "iterate", "run"].every(name => typeof Reflect.get(value, name) === "function");
}

type IndirectRead = { sql: string; key: unknown; tables: ReadonlyMap<string, number> };

export function observeIndirectReads({ DatabaseSync: Database, constants }: Pick<SQLite, "DatabaseSync" | "constants">, prepareRead: ReturnType<typeof createReadPreparer>,
  record?: (read: IndirectRead) => void) {
  using probe = new Database(":memory:");
  const prototype = Reflect.getPrototypeOf(probe.createTagStore());
  assert.ok(isTagPrototype(prototype));
  const reads: IndirectRead[] = [];
  function capture(read: IndirectRead) {
    if (record) record(read);
    else reads.push(read);
  }
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const exec = Database.prototype.exec;
  const direct = vi.spyOn(Database.prototype, "exec").mockImplementation(function(this: DatabaseSync, sql: string) {
    const { tables } = withReadTables(this, constants, () => exec.call(this, sql));
    capture({ sql, tables, key: undefined });
  });
  function trace<Result>(execute: (this: SQLTagStore, ...args: Parameters<SQLTagStore["get"]>) => Result) {
    return function(this: SQLTagStore, ...args: Parameters<SQLTagStore["get"]>) {
      const sql = args[0].join("?");
      const { tables } = prepareRead(this.db, sql);
      capture({ sql, tables, key: args[1] });
      return execute.apply(this, args);
    };
  }
  // eslint-disable-next-line @typescript-eslint/unbound-method -- trace forwards the native receiver.
  const { get, all, iterate, run } = prototype;
  const tags = [
    vi.spyOn(prototype, "get").mockImplementation(trace(get)),
    vi.spyOn(prototype, "all").mockImplementation(trace(all)),
    vi.spyOn(prototype, "iterate").mockImplementation(trace(iterate)),
    vi.spyOn(prototype, "run").mockImplementation(trace(run)),
  ];
  return { reads, restore() { direct.mockRestore(); for (const tag of tags) tag.mockRestore(); } };
}

function journal(tables: ReadonlyMap<string, number>) {
  return tables.has("commands") || tables.has("command_audits") || tables.has("run_references");
}

function checkCommands(reads: readonly IndirectRead[], pauseIds: ReadonlySet<string>, passes: number) {
  const commands = new Map<string, number>();
  for (const { sql, key, tables } of reads) {
    if (!journal(tables)) continue;
    assert.equal(sql, "SELECT * FROM commands WHERE id = ?", "unprojected journal read");
    assert.ok(typeof key === "string" && pauseIds.has(key), "only retry pause commands need hydration");
    const count = (commands.get(key) ?? 0) + 1;
    commands.set(key, count);
    assert.ok(count <= passes, "at most one missing pause lookup per pass");
  }
}

type Sources = Map<StatementSync, ReadonlyMap<string, number>>;
type Readers = readonly { mock: { contexts: readonly unknown[] } }[];

export function countExecutions(counts: Record<string, number>, readers: Readers, Statement: SQLite["StatementSync"], offsets: number[] = []) {
  for (const [index, reader] of readers.entries()) {
    for (const statement of reader.mock.contexts.slice(offsets[index])) {
      assert.ok(statement instanceof Statement);
      addCount(counts, statementKey(statement.sourceSQL));
    }
  }
}

function markReads(sources: Sources, tags: readonly IndirectRead[], readers: Readers, Statement: SQLite["StatementSync"]) {
  const prepared = sources.size, tagged = tags.length;
  const offsets = readers.map(reader => reader.mock.contexts.length);
  const counts = emptyCounts();
  return { counts, finish() {
    for (const [statement, tables] of [...sources].slice(prepared)) countStatement(counts, statement.sourceSQL, tables, 0);
    for (const tag of tags.slice(tagged)) countStatement(counts, tag.sql, tag.tables, 1);
    countExecutions(counts.executions, readers, Statement, offsets);
    return counts;
  } };
}

export function observeHydration(sqlite: SQLite, passes: number) {
  const { StatementSync } = sqlite;
  const prepareRead = createReadPreparer(sqlite);
  const tags = observeIndirectReads(sqlite, prepareRead);
  const pauseIds = new Set<string>();
  const readers = [
    vi.spyOn(StatementSync.prototype, "run"), vi.spyOn(StatementSync.prototype, "get"),
    vi.spyOn(StatementSync.prototype, "iterate"), vi.spyOn(StatementSync.prototype, "all"),
  ];
  const auditIds: string[] = [];
  const sources = new Map<StatementSync, ReadonlyMap<string, number>>();
  let connection: DatabaseSync | undefined;
  return { auditIds, pauseIds, mark: () => markReads(sources, tags.reads, readers, StatementSync), prepare(database: DatabaseSync, sql: string) {
    connection = database;
    const { statement, tables } = prepareRead(database, sql);
    sources.set(statement, tables);
    return { statement, tables };
  }, check(expected: ReadonlyMap<string, number>) {
    const executions = new Map<string, number>();
    const audits = new Set<string>();
    for (const reader of readers) {
      for (const [index, statement] of reader.mock.contexts.entries()) {
        assert.ok(statement instanceof StatementSync);
        const sql = statement.sourceSQL.trim();
        if (/^EXPLAIN /iu.test(sql)) continue;
        assert.ok(connection);
        const tables = sources.get(statement) ?? prepareRead(connection, sql).tables;
        if (!journal(tables)) continue;
        const key: unknown = reader.mock.calls[index]?.[0];
        if (tables.has("commands") && /\bAS lookup_json\b/u.test(sql)) {
          assert.ok(typeof key === "string");
          executions.set(key, (executions.get(key) ?? 0) + 1);
          continue;
        }
        const native = sql === "SELECT * FROM command_audits INDEXED BY command_audits_command_idx WHERE command_id = ? ORDER BY id";
        if (native) assert.equal(tables.get("command_audits"), 6);
        else assert.match(sql, /^SELECT \* FROM command_audits WHERE command_id = \? ORDER BY id$/u, "unprojected journal read");
        assert.ok(typeof key === "string" && auditIds.includes(key) && !audits.has(key), "audit executions require one matching command");
        audits.add(key);
      }
    }
    assert.deepEqual(executions, expected, "projection executions");
    assert.deepEqual([...audits].sort(), [...auditIds].sort(), "audit executions");
    checkCommands(tags.reads, pauseIds, passes);
  }, restore() { tags.restore(); for (const spy of readers) spy.mockRestore(); } };
}

import assert from "node:assert/strict";
import type { constants, DatabaseSync, StatementSync, SQLTagStore } from "node:sqlite";
import { vi } from "vitest";

type SQLite = { constants: typeof constants; DatabaseSync: typeof DatabaseSync; StatementSync: typeof StatementSync };

export function createReadPreparer({ DatabaseSync, constants }: Pick<SQLite, "DatabaseSync" | "constants">) {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const prepare = DatabaseSync.prototype.prepare;
  return function prepareRead(database: DatabaseSync, sql: string) {
    const tables = new Map<string, number>();
    database.setAuthorizer((action, table) => {
      if (action === constants.SQLITE_READ && table !== null) tables.set(table, (tables.get(table) ?? 0) + 1);
      return constants.SQLITE_OK;
    });
    try { return { statement: prepare.call(database, sql), tables }; }
    finally { database.setAuthorizer(null); }
  };
}

export function observeReceiptReads(sqlite: SQLite) {
  const { DatabaseSync, StatementSync } = sqlite;
  const prepareRead = createReadPreparer(sqlite);
  const tags = observeTaggedReads(DatabaseSync, prepareRead);
  const decoded = vi.spyOn(JSON, "parse");
  const results = new Set<unknown>();
  let receiptQuery: StatementSync | undefined;
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, sql: string) {
    const { statement, tables } = prepareRead(this, sql);
    if (tables.has("run_receipts")) receiptQuery = statement;
    if (tables.has("run_results")) results.add(statement);
    return statement;
  });
  const all = vi.spyOn(StatementSync.prototype, "all");
  const get = vi.spyOn(StatementSync.prototype, "get");
  const iterate = vi.spyOn(StatementSync.prototype, "iterate");
  return {
    check(runId: string, version: number) {
      for (const { tables } of tags.reads) {
        assert.ok(!tables.has("run_results") && !tables.has("run_receipts"), "tagged settlement read");
      }
      assert.ok(receiptQuery);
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
      return receiptQuery;
    },
    restore() {
      tags.restore();
      for (const mock of [spy, all, get, iterate, decoded]) mock.mockRestore();
    },
  };
}

function isTagPrototype(value: unknown): value is SQLTagStore {
  return typeof value === "object" && value !== null && ["all", "get", "iterate", "run"].every(name => typeof Reflect.get(value, name) === "function");
}

type TaggedRead = { sql: string; key: unknown; tables: ReadonlyMap<string, number> };

export function observeTaggedReads(Database: typeof DatabaseSync, prepareRead: ReturnType<typeof createReadPreparer>,
  record?: (read: TaggedRead) => void) {
  using probe = new Database(":memory:");
  const prototype = Reflect.getPrototypeOf(probe.createTagStore());
  assert.ok(isTagPrototype(prototype));
  const reads: TaggedRead[] = [];
  function trace<Result>(execute: (this: SQLTagStore, ...args: Parameters<SQLTagStore["get"]>) => Result) {
    return function(this: SQLTagStore, ...args: Parameters<SQLTagStore["get"]>) {
      const sql = args[0].join("?");
      const { tables } = prepareRead(this.db, sql);
      const read = { sql, tables, key: args[1] };
      if (record) record(read);
      else reads.push(read);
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
  return { reads, restore() { for (const tag of tags) tag.mockRestore(); } };
}

function journal(tables: ReadonlyMap<string, number>) {
  return tables.has("commands") || tables.has("command_audits") || tables.has("run_references");
}

function checkCommands(reads: readonly TaggedRead[], pauseIds: ReadonlySet<string>, passes: number) {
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

export function observeHydration(sqlite: SQLite, passes: number) {
  const { StatementSync } = sqlite;
  const prepareRead = createReadPreparer(sqlite);
  const tags = observeTaggedReads(sqlite.DatabaseSync, prepareRead);
  const pauseIds = new Set<string>();
  const readers = [vi.spyOn(StatementSync.prototype, "get"), vi.spyOn(StatementSync.prototype, "iterate"), vi.spyOn(StatementSync.prototype, "all")];
  const auditIds = new Set<string>();
  const sources = new Map<StatementSync, ReadonlyMap<string, number>>();
  let connection: DatabaseSync | undefined;
  return { auditIds, pauseIds, prepare(database: DatabaseSync, sql: string) {
    connection = database;
    const { statement, tables } = prepareRead(database, sql);
    sources.set(statement, tables);
    return statement;
  }, check() {
    const audits = new Set<string>();
    for (const reader of readers) {
      for (const [index, statement] of reader.mock.contexts.entries()) {
        assert.ok(statement instanceof StatementSync);
        const sql = statement.sourceSQL.trim();
        if (/^EXPLAIN /iu.test(sql)) continue;
        assert.ok(connection);
        const tables = sources.get(statement) ?? prepareRead(connection, sql).tables;
        if (!journal(tables) || (tables.has("commands") && /\bAS lookup_json\b/u.test(sql))) continue;
        assert.match(sql, /^SELECT \* FROM command_audits WHERE command_id = \? ORDER BY id$/u, "unprojected journal read");
        const key: unknown = reader.mock.calls[index]?.[0];
        assert.ok(typeof key === "string" && auditIds.has(key) && !audits.has(key), "one audit per matching command");
        audits.add(key);
      }
    }
    checkCommands(tags.reads, pauseIds, passes);
  }, restore() { tags.restore(); for (const spy of readers) spy.mockRestore(); } };
}

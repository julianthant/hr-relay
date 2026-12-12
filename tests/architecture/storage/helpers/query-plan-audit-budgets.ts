import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { inspectOpenDatabase } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { invariantQueries } from "../../../../src/backend/storage/sqlite/authority-stored-rows.js";
import * as records from "../../../../src/backend/storage/sqlite/native-record-row.js";
import { boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import type { trustWorld } from "../../../support/helpers/backend/trust-authority-fixture.js";

export function reopenForAudit(fixture: Awaited<ReturnType<typeof trustWorld>>) {
  const { admission, path } = fixture.profile;
  return AuthorityDatabase.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "query-budget" },
    fixture.world.clock, undefined, undefined, undefined, boundProfileCredentials(admission));
}

function observeReads(select: (sql: string) => string | undefined, repeat = false) {
  const reads: { name: string; executions: () => number; restore: () => void }[] = [];
  const decode = vi.spyOn(records, "nativeOrdinaryRecordFromRow");
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const prepare = DatabaseSync.prototype.prepare;
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    const name = select(sql);
    if (name !== undefined) {
      const execute = statement.all.bind(statement);
      let executions = 0;
      const all = vi.spyOn(statement, "all").mockImplementation((...parameters) => {
        if (repeat && executions > 0) return this.prepare(sql).all(...parameters);
        executions++;
        return execute(...parameters);
      });
      const get = vi.spyOn(statement, "get");
      const iterate = vi.spyOn(statement, "iterate");
      reads.push({ name, executions: () => executions + get.mock.calls.length + iterate.mock.calls.length,
        restore: () => { all.mockRestore(); get.mockRestore(); iterate.mockRestore(); } });
    }
    return statement;
  });
  return {
    count(name: string) {
      const matches = reads.filter(read => read.name === name);
      return { prepares: matches.length, queries: matches.reduce((sum, read) => sum + read.executions(), 0),
        decoded: decode.mock.calls.filter(([table]) => table === name).length };
    },
    restore() {
      spy.mockRestore();
      decode.mockRestore();
      for (const read of reads) read.restore();
    },
  };
}

const reviewedInvariants = [
  "run-owner-exclusivity", "run-completion-revisions", "run-completion-consequences", "final-runs-bind-result-owner",
  "failed-runs-bind-failure", "failures-bind-failed-run", "failure-identity-matches-run", "run-result-identity-matches-run",
  "results-bind-terminal-run", "worker-owns-at-most-one-active-run", "started-dry-run-scenario-result-binds-run",
];

function storageTable(sql: string) {
  return /(?:\bFROM\b|\bJOIN\b|,)\s*(?:["`[]?\w+["`\]]?\s*\.\s*)?["`[]?(runs|run_receipts|run_failures)\b/iu.exec(sql)?.[1]?.toLowerCase();
}

function startupRead(sql: string, invariants: ReadonlyMap<string, string>) {
  const table = storageTable(sql);
  if (table === undefined) return undefined;
  const invariant = invariants.get(sql);
  if (invariant !== undefined && reviewedInvariants.includes(invariant)) return invariant;
  if (/^SELECT 1 FROM (?:runs r LEFT JOIN run_search s|run_search s LEFT JOIN runs r) ON /u.test(sql)) return "search coverage";
  if (/^SELECT \* FROM (?:runs|run_failures) WHERE id\s*=\s*\?$/u.test(sql)) return table + " by id";
  if (/^SELECT payload_json FROM run_failures WHERE run_id=\?$/u.test(sql)) return "search failure";
  if (sql.startsWith("SELECT 1 FROM run_receipts receipt JOIN ") && sql.includes("WHERE receipt.run_id=?")) return "search receipt";
  if (sql.includes("FROM runs ocr") && sql.includes("ocr.parent_id=?")) return "search OCR";
  return table;
}

export function auditStartupReads(path: string, rows: number, extra?: { name?: string; sql: string }) {
  using raw = new DatabaseSync(path, { readOnly: true });
  raw.exec("BEGIN");
  const ready = raw.prepare("SELECT search_state FROM database_states WHERE id=1").get()?.search_state === "ready";
  const indexed = ready ? rows : 0;
  const stored = raw.prepare("SELECT lifecycle_json, payload_json FROM runs JOIN run_failures ON runs.id=run_failures.run_id").all();
  assert.equal(stored.length, rows);
  const decoded = vi.spyOn(JSON, "parse");
  const invariants = new Map<string, string>(invariantQueries().map(({ sql, name }) => [sql, name]));
  if (extra?.name) invariants.set(extra.sql, extra.name);
  const observed = observeReads(sql => startupRead(sql, invariants));
  try {
    assert.equal(inspectOpenDatabase(raw, false, false).quickCheck, "ok");
    if (extra) raw.prepare(extra.sql).all();
    for (const table of ["runs", "run_failures", "run_receipts", ...reviewedInvariants]) {
      const { prepares, queries } = observed.count(table);
      assert.deepEqual({ prepares, queries }, { prepares: 1, queries: 1 }, table + " scan budget");
    }
    assert.equal(observed.count("search coverage").queries, ready ? 2 : 0);
    assert.equal(observed.count("runs by id").queries, rows * 2 + indexed, "timeline, terminal and search owners");
    assert.equal(observed.count("run_failures by id").queries, rows, "terminal failure owners");
    assert.equal(observed.count("search failure").queries, indexed);
    assert.equal(observed.count("search receipt").queries, indexed);
    assert.ok(observed.count("search OCR").queries <= indexed);
    for (const row of stored) {
      assert.equal(decoded.mock.calls.filter(([text]) => text === row.lifecycle_json).length, ready ? 4 : 3, "run and owner decodes");
      assert.equal(decoded.mock.calls.filter(([text]) => text === row.payload_json).length, ready ? 3 : 2, "failure and owner decodes");
    }
    assert.equal(observed.count("run_failures").decoded, rows * 2, "stored and terminal failure validation");
    assert.equal(observed.count("run_receipts").decoded, rows, "one receipt decode per stored settlement");
  } finally { observed.restore(); decoded.mockRestore(); }
}

function batchRead(sql: string) {
  if (/FROM run_results WHERE run_id=\? AND settlement_version<\?/u.test(sql)) return "authentication";
  return storageTable(sql);
}

export function auditBatchReads(database: AuthorityDatabase, pages: readonly string[][], repeat = false, extra?: () => void) {
  const { failures, evidenceReceipts } = database.authority;
  const expected = pages.map(ids => ({
    failures: new Map(ids.map(id => [id, failures.listByRun(id)])),
    receipts: new Map(ids.map(id => [id, evidenceReceipts.findByRun(id)])),
  }));
  const observed = observeReads(batchRead, repeat);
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
      assert.deepEqual(observed.count("authentication"), { prepares: decoded, queries: decoded, decoded: 0 });
      const prepares = Math.min(queries, 1);
      assert.ok(outcomes.prepares === prepares && receipts.prepares === prepares,
        `expected one prepare per connection, got failures=${String(outcomes.prepares)} receipts=${String(receipts.prepares)}`);
    }
  } finally { observed.restore(); }
}

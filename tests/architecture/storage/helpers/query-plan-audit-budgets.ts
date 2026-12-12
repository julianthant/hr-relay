import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import * as bindings from "../../../../src/backend/storage/sqlite/authority-database/repository-binding.js";
import { inspectOpenDatabase } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import * as records from "../../../../src/backend/storage/sqlite/native-record-row.js";
import { boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import type { trustWorld } from "../../../support/helpers/backend/trust-authority-fixture.js";

export function reopenForAudit(fixture: Awaited<ReturnType<typeof trustWorld>>, repeat: boolean) {
  const { admission, path } = fixture.profile;
  const bind = bindings.bindAuthorityConnection;
  const binding = vi.spyOn(bindings, "bindAuthorityConnection");
  if (repeat) binding.mockImplementation((database, access) => bind(database, { ...access, reused: { prepare: sql => access.prepare(sql) } }));
  try {
    return AuthorityDatabase.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "query-budget" },
      fixture.world.clock, undefined, undefined, undefined, boundProfileCredentials(admission));
  } finally { binding.mockRestore(); }
}

function observeReads(select: (sql: string) => string | undefined) {
  const reads: { name: string; executions: () => number; restore: () => void }[] = [];
  const decode = vi.spyOn(records, "nativeOrdinaryRecordFromRow");
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const prepare = DatabaseSync.prototype.prepare;
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, sql: string) {
    const statement = prepare.call(this, sql);
    const name = select(sql);
    if (name !== undefined) {
      const all = vi.spyOn(statement, "all");
      const get = vi.spyOn(statement, "get");
      const iterate = vi.spyOn(statement, "iterate");
      reads.push({ name, executions: () => all.mock.calls.length + get.mock.calls.length + iterate.mock.calls.length,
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

export function auditStartupReads(path: string, rows: number) {
  using raw = new DatabaseSync(path, { readOnly: true });
  raw.exec("BEGIN");
  const observed = observeReads(sql => /^SELECT \* FROM (runs|run_receipts|run_failures) ORDER BY /iu.exec(sql.trim())?.[1]);
  try {
    assert.equal(inspectOpenDatabase(raw, false, false).quickCheck, "ok");
    for (const table of ["runs", "run_failures", "run_receipts"]) {
      const { prepares, queries } = observed.count(table);
      assert.deepEqual({ prepares, queries }, { prepares: 1, queries: 1 }, table);
    }
    assert.equal(observed.count("run_receipts").decoded, rows, "one receipt decode per stored settlement");
  } finally { observed.restore(); }
}

function batchRead(sql: string) {
  if (/FROM run_results WHERE run_id=\? AND settlement_version<\?/u.test(sql)) return "authentication";
  return /\bFROM (run_failures|run_receipts)\b/iu.exec(sql)?.[1];
}

export function auditBatchReads(database: AuthorityDatabase, pages: readonly string[][]) {
  const { failures, evidenceReceipts } = database.authority;
  const expected = pages.map(ids => ({
    failures: new Map(ids.map(id => [id, failures.listByRun(id)])),
    receipts: new Map(ids.map(id => [id, evidenceReceipts.findByRun(id)])),
  }));
  const observed = observeReads(batchRead);
  let queries = 0, decoded = 0;
  try {
    for (const [index, ids] of pages.entries()) {
      assert.deepEqual(failures.listByRuns(ids), expected[index].failures);
      assert.deepEqual(evidenceReceipts.findByRuns(ids), expected[index].receipts);
      if (ids.length > 0) queries++;
      decoded += ids.length;
      const outcomes = observed.count("run_failures"), receipts = observed.count("run_receipts");
      for (const count of [outcomes, receipts]) assert.deepEqual({ queries: count.queries, decoded: count.decoded }, { queries, decoded });
      assert.deepEqual(observed.count("authentication"), { prepares: decoded, queries: decoded, decoded: 0 });
      const prepares = Math.min(queries, 1);
      assert.ok(outcomes.prepares === prepares && receipts.prepares === prepares,
        `expected one prepare per connection, got failures=${String(outcomes.prepares)} receipts=${String(receipts.prepares)}`);
    }
  } finally { observed.restore(); }
}

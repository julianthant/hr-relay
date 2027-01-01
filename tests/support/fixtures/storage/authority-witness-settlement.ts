import assert from "node:assert/strict";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import { vi } from "vitest";
import { requireStoreWitness, type storeOwner } from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { readFenceTree } from "../../../../src/backend/storage/sqlite/restore-fence-digest.js";
import { deriveBulkChildCommand } from "../../../../src/rules/commands/command-groups.js";
import { BulkRunCommandRequestSchema, deriveBulkRunCommandFingerprint } from "../../../../src/rules/commands/commands.js";
import { accountingRecords } from "../../helpers/backend/authority-accounting-records.js";
import { uuidOf } from "../../helpers/backend/dashboard-run-seeds.js";

const REQUEST = BulkRunCommandRequestSchema.parse({ ...accountingRecords().BULK_COMMAND_ACCEPTANCE.request,
  targets: [{ runId: uuidOf(11), expectedVersion: 1 }, { runId: uuidOf(12), expectedVersion: 1 }] });
export const ACCEPTANCE = { bulkCommandId: REQUEST.bulkCommandId, request: REQUEST, requestFingerprint: deriveBulkRunCommandFingerprint(REQUEST) };
export const [CHILD, WAITING_CHILD] = REQUEST.targets.map(target => deriveBulkChildCommand(REQUEST, target));
type NativeWitnessReads = { DatabaseSync: typeof DatabaseSync; StatementSync: typeof StatementSync };

export async function countReads({ StatementSync }: NativeWitnessReads, work: () => unknown, observe?: (sql: string, key: unknown) => void) {
  const executed: string[] = [];
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the original statement.
  const { all, get, iterate } = StatementSync.prototype;
  const reads = [
    vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: StatementSync, ...parameters) {
      executed.push(this.sourceSQL);
      observe?.(this.sourceSQL, parameters[0]);
      return Reflect.apply(all, this, parameters);
    }),
    vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (this: StatementSync, ...parameters) {
      executed.push(this.sourceSQL);
      observe?.(this.sourceSQL, parameters[0]);
      return Reflect.apply(get, this, parameters);
    }),
    vi.spyOn(StatementSync.prototype, "iterate").mockImplementation(function (this: StatementSync, ...parameters) {
      executed.push(this.sourceSQL);
      observe?.(this.sourceSQL, parameters[0]);
      return Reflect.apply(iterate, this, parameters);
    }),
  ];
  try {
    await work();
    const count = (start: string) => executed.filter(sql => sql.startsWith(start)).length;
    return {
      runProofs: count('SELECT * FROM runs ORDER BY "id" LIMIT 256'),
      writeSummaries: count('SELECT * FROM write_intents ORDER BY "id" LIMIT 256'),
      activity: executed.filter(sql => sql === "SELECT * FROM write_intents ORDER BY id").length,
      bulkParents: count("SELECT request_json AS payload_json FROM commands WHERE family = 'bulk-parent'"),
      admissions: count("SELECT id AS commandId,"),
    };
  } finally {
    for (const read of reads) read.mockRestore();
  }
}

export function assertFullProof({ DatabaseSync }: NativeWitnessReads, store: ReturnType<typeof storeOwner>, path: string) {
  using raw = new DatabaseSync(path, { readOnly: true });
  const proof = readFenceTree(raw);
  assert.equal(requireStoreWitness(store).fences, proof.digest);
  return proof.digest;
}

export function settleCommands(database: AuthorityDatabase, first: number, count: number) {
  database.withAuthorityTransaction(({ commands, commandAudits }) => {
    for (let seed = first; seed < first + count; seed++) {
      const commandId = uuidOf(seed), request = { ...CHILD, commandId };
      assert.equal(commands.insert(request).state, "inserted");
      assert.equal(commandAudits.insert({
        auditId: uuidOf(seed + 1000), request, completedAt: request.requestedAt,
        result: { state: "applied", commandId, affectedTargets: [{ family: "run", runId: REQUEST.targets[0].runId }] },
        versionChanges: [], affectedDependencyIds: [],
      }).state, "inserted");
    }
  });
}

export async function assertSettlement(
  native: NativeWitnessReads,
  { database, store, path }: { database: AuthorityDatabase; store: ReturnType<typeof storeOwner>; path: string },
  first: number, cold = false,
) {
  const before = requireStoreWitness(store, path);
  const reads: string[] = [];
  const counts = await countReads(native, () => settleCommands(database, first, 2), (sql, key) => {
    const table = /\bFROM\s+(commands|command_audits)\b/iu.exec(sql)?.[1];
    if (!table || / WHERE id\s*=\s*\?$/u.test(sql) || sql.endsWith(" WHERE family = 'bulk-parent'")) return;
    if (cold && sql === `SELECT * FROM ${table} ORDER BY "id" LIMIT 256`) {
      reads.push(table);
      return;
    }
    assert.equal(sql, `SELECT * FROM ${table} WHERE "id"=?`);
    assert.equal(typeof key, "string");
    reads.push(`${table}:${String(key)}`);
  });
  const scans = cold ? 1 : 0;
  assert.deepEqual(counts, { runProofs: scans, writeSummaries: scans, activity: 0, bulkParents: 1, admissions: 0 });
  const expected = [first, first + 1].flatMap(seed => [
    `commands:${uuidOf(seed)}`, `command_audits:${uuidOf(seed + 1000)}`,
  ]);
  if (cold) expected.push("commands", "command_audits");
  assert.deepEqual(reads.sort(), expected.sort());
  assert.equal(requireStoreWitness(store, path).generation, before.generation + 1);
  assert.notEqual(assertFullProof(native, store, path), before.fences);
}

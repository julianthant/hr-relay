import assert from "node:assert/strict";
import { it } from "vitest";
import { readRestoreWriteFences } from "../../../../src/backend/storage/sqlite/restore-write-fences.js";
import { WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";

function reader(tables: Readonly<Record<string, readonly unknown[]>>) {
  return { prepare(sql: string) { const table = /FROM ([a-z_]+)/u.exec(sql)?.[1];
    if (table === undefined) throw new Error("unexpected fixture query");
    return { all: () => tables[table] ?? [] };
  } };
}

it("preserves orphaned attempts and parked runs even when their intent row is absent", () => {
  const attempt = { id: WRITE_ATTEMPT.writeAttemptId, intent_id: WRITE_ATTEMPT.writeIntentId, generation: WRITE_ATTEMPT.generation,
    run_id: WRITE_ATTEMPT.runId, payload_json: JSON.stringify(WRITE_ATTEMPT) };
  const source = readRestoreWriteFences(reader({ write_attempts: [attempt], runs: [{ id: "run", state: "parked-write",
    lifecycle_json: JSON.stringify({ lifecycle: { state: "parked-write", writeIntentId: WRITE_ATTEMPT.writeIntentId } }) }] }));
  assert.deepEqual(source.unresolved, [WRITE_ATTEMPT.writeIntentId]);
  assert.equal(source.tables.find(table => table.name === "write_attempts")?.rows.length, 1);
});

const fencedSpan = { cursor: 1, operation_id: null, payload_json: JSON.stringify({ kind: "span", event: { t: "transaction.fenced" } }) };

it("preserves standalone external-write spans in run evidence and refuses unreadable fence metadata", () => {
  const source = readRestoreWriteFences(reader({ sqlite_schema: [{ name: "run_evidence" }], run_evidence: [fencedSpan] }));
  assert.equal(source.tables.find(table => table.name === "run_evidence")?.rows.length, 1);
  assert.throws(() => readRestoreWriteFences(reader({ runs: [{ id: "run", state: "terminal", lifecycle_json: "unreadable" }] })));
});

it("preserves standalone external-write spans in a predecessor store's timeline", () => {
  const source = readRestoreWriteFences(reader({ timeline_events: [fencedSpan] }));
  assert.equal(source.tables.find(table => table.name === "timeline_events")?.rows.length, 1);
});

it("refuses a status column that hides an unresolved intent payload", () => {
  assert.throws(() => readRestoreWriteFences(reader({ write_intents: [{ id: WRITE_INTENT_ATTEMPTING.writeIntentId, status: "committed", generation: WRITE_INTENT_ATTEMPTING.generation,
    run_id: WRITE_INTENT_ATTEMPTING.runId, payload_json: JSON.stringify(WRITE_INTENT_ATTEMPTING) }] })), /fence-record-invalid/u);
});

for (const table of ["deleted_runs", "artifacts"] as const) it(`preserves ${table} even without an unresolved intent`, () => {
  const source = readRestoreWriteFences(reader({ [table]: [{ id: "durable-external-effect", payload_json: "retained" }] }));
  assert.equal(source.tables.find(value => value.name === table)?.rows.length, 1);
});

it("proves the source of a deleted run with the rest of its record", () => {
  const rowsWith = (receipt: object) => readRestoreWriteFences(reader({ deleted_runs: [{ run_id: "middle", receipt_json: JSON.stringify(receipt) }] }))
    .tables.find(table => table.name === "deleted_runs")?.rows;
  assert.deepEqual(rowsWith({ runId: "middle", sourceRunId: "first" })?.map((row): unknown => JSON.parse(row)),
    [{ run_id: "middle", receipt_json: JSON.stringify({ runId: "middle", sourceRunId: "first" }) }]);
  assert.notDeepEqual(rowsWith({ runId: "middle", sourceRunId: "first" }), rowsWith({ runId: "middle" }));
});

it("reads the stored lifecycle wrapper and refuses a hidden parked state", () => {
  assert.doesNotThrow(() => readRestoreWriteFences(reader({ runs: [{ id: "run", state: "queued", lifecycle_json: JSON.stringify({ lifecycle: { state: "queued" } }) }] })));
  assert.throws(() => readRestoreWriteFences(reader({ runs: [{ id: "run", state: "queued", lifecycle_json: JSON.stringify({ lifecycle: { state: "parked-write", writeIntentId: WRITE_ATTEMPT.writeIntentId } }) }] })), /run-fence-record-invalid/u);
});

it("refuses repair that loses a held identity-session lease even without a write intent", () => {
  const lease = { id: "a".repeat(64), generation: 1, worker_id: "onbase-worker-1", worker_lease_generation: 1,
    session_id: "11111111-1111-4111-8111-111111111111", acquired_at: "2026-11-02T12:00:00.000Z", released_at: null };
  const source = readRestoreWriteFences(reader({ sqlite_schema: [{ name: "exclusive_session_leases" }], exclusive_session_leases: [lease] }));
  assert.equal(source.tables.find(table => table.name === "exclusive_session_leases")?.rows.length, 1);
  const released = readRestoreWriteFences(reader({ sqlite_schema: [{ name: "exclusive_session_leases" }],
    exclusive_session_leases: [{ ...lease, released_at: lease.acquired_at }] }));
  assert.equal(released.tables.length, 0);
});

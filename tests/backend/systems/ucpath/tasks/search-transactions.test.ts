import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createDeterministicUcpathSmartHrDriver } from "../../../../../src/backend/systems/ucpath/driver/smart-hr-fake.js";
import { searchTransactionsTask } from "../../../../../src/backend/systems/ucpath/tasks/search-transactions.js";
import { UcpathSearchTransactions } from "../../../../../src/models/systems/ucpath/search-transactions.js";
import type { UcpathTransactionFindings } from "../../../../../src/models/ui/ucpath-transaction-findings.js";
import { UcpathTransactionFindingsSchema } from "../../../../../src/models/ui/ucpath-transaction-findings.js";

const example = UcpathSearchTransactions.example;
const { emplId, observedAt } = example;
assert.equal(example.state, "matched");
const [row] = example.rows;
assert.ok(row);
const finding = { ...row, emplId, displayedName: "Synthetic Person", detailVerified: true as const };

function complete(rows = [finding]): UcpathTransactionFindings {
  return UcpathTransactionFindingsSchema.parse({
    state: "read", emplId, observedAt, rows, scannedRowCount: rows.length,
    source: "ss-smart-hr-list-and-detail", completeness: { state: "complete", reportedRowCount: rows.length },
  });
}

async function search(scan: UcpathTransactionFindings, filters: Record<string, string> = {}) {
  const driver = createDeterministicUcpathSmartHrDriver({ scan: { state: "read", emplId, observedAt, scannedRowCount: 0, rows: [] } });
  const readTransactionFindings = vi.fn(async () => scan);
  const recordData = vi.fn();
  const result = await searchTransactionsTask.impl.run({
    input: UcpathSearchTransactions.input.parse({ source: "smart-hr", emplId, ...filters }),
    ctx: {
      driver: { ...driver, readTransactionFindings },
      signal: new AbortController().signal, recordData,
      log: { debug() {}, info() {}, warn() {} }, captureScreenshot: async () => {},
      fail(_code, message): never { throw new Error(message); },
    },
  });
  assert.deepEqual(readTransactionFindings.mock.calls, [[{ emplId }]]);
  assert.ok(!JSON.stringify(recordData.mock.calls).includes(finding.displayedName));
  return UcpathSearchTransactions.output.parse(result);
}

it("returns every verified row from a complete employee scan", async () => {
  assert.deepEqual(await search(complete()), example);
});

it("returns only verified rows that match every exact, status, action and inclusive date filter", async () => {
  const scan = complete([finding, { ...finding, transactionId: "T12345678" }]);
  assert.deepEqual(await search(scan, {
    transactionNumber: row.transactionId, status: "Pending", action: "ter", from: "2026-07-01", through: "2026-07-01",
  }), example);
});

it.each([
  ["exact ID", { transactionNumber: "T12345678" }],
  ["status", { status: "Approved" }],
  ["action", { action: "HIR" }],
  ["lower date", { from: "2026-07-02" }],
  ["upper date", { through: "2026-06-30" }],
] as const)("reports no match on a complete scan excluded by %s", async (_label, filters) => {
  assert.deepEqual(await search(complete(), filters), { state: "no-match", source: "smart-hr", emplId, observedAt, rows: [] });
});

it("distinguishes an explicitly empty scan from an unreadable search", async () => {
  assert.equal((await search(complete([]))).state, "no-match");
  const unreadable = await search({
    state: "unreadable", emplId, observedAt, reason: "Synthetic source failure",
    diagnostic: { state: "not-attempted", cause: "not-indeterminate-settlement" },
  });
  assert.deepEqual(unreadable, { state: "unknown", source: "smart-hr", emplId, observedAt, reason: "unreadable" });
});

it("refuses a capped scan, a different employee or an invalid date needed by a filter", async () => {
  const rows = Array.from({ length: 300 }, (_, index) => ({ ...finding, transactionId: `T${String(1000000 + index)}` }));
  const capped = UcpathTransactionFindingsSchema.parse({
    ...complete([]), completeness: { state: "incomplete", reason: "search-cap", reportedRowCount: 300 }, scannedRowCount: 300, rows,
  });
  const queries: Record<string, string>[] = [{}, { transactionNumber: row.transactionId }, { transactionNumber: "T1000000" }];
  for (const filters of queries) {
    assert.deepEqual(await search(capped, filters), { state: "unknown", source: "smart-hr", emplId, observedAt, reason: "search-cap" });
  }
  const other = UcpathTransactionFindingsSchema.parse({ ...complete([]), emplId: "10000002" });
  assert.deepEqual(await search(other), { state: "unknown", source: "smart-hr", emplId, observedAt, reason: "subject-mismatch" });
  const invalid = complete([{ ...finding, startDate: "02/30/2026" }]);
  assert.deepEqual(await search(invalid, { from: "2026-02-01" }),
    { state: "unknown", source: "smart-hr", emplId, observedAt, reason: "invalid-start-date" });
});

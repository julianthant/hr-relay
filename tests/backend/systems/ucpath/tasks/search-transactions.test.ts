import assert from "node:assert/strict";
import { it, vi } from "vitest";
import { createDeterministicUcpathSmartHrDriver } from "../../../../../src/backend/systems/ucpath/driver/smart-hr-fake.js";
import { searchTransactionsTask } from "../../../../../src/backend/systems/ucpath/tasks/search-transactions.js";
import { UcpathSearchTransactions, ucpathUnsupportedApprovalStatusScan } from "../../../../../src/models/systems/ucpath/search-transactions.js";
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
  }), { ...example, scannedRowCount: 2, appliedFilters: ["transactionNumber", "status", "action", "from", "through"],
    excludedByFilter: [
      { filter: "transactionNumber", excludedCount: 1 }, { filter: "status", excludedCount: 0 },
      { filter: "action", excludedCount: 0 }, { filter: "from", excludedCount: 0 }, { filter: "through", excludedCount: 0 },
    ] });
});

it.each([
  ["Terminatn", "TER"],
  ["TER", "Terminatn"],
  ["Termination", "TER"],
] as const)("treats termination label %s as equal to row action %s", async (action, rowAction) => {
  const scan = complete([{ ...finding, action: rowAction }]);
  const result = await search(scan, { action });
  assert.equal(result.state, "matched");
  if (result.state !== "matched") throw new Error("matched termination required");
  assert.equal(result.rows[0]?.action, rowAction);
});

it.each([
  ["exact ID", { transactionNumber: "T12345678" }, "transactionNumber"],
  ["status", { status: "Approved" }, "status"],
  ["termination action", { action: "TER" }, "action"],
  ["lower date", { from: "2026-07-02" }, "from"],
  ["upper date", { through: "2026-06-30" }, "through"],
] as const)("reports a filtered no-match on a complete scan excluded by %s", async (_label, filters, filter) => {
  const scan = filter === "action" ? complete([{ ...finding, action: "HIR" }]) : complete();
  assert.deepEqual(await search(scan, filters), {
    state: "filtered-no-match", source: "smart-hr", emplId, observedAt, rows: [],
    scannedRowCount: 1, appliedFilters: [filter], excludedByFilter: [{ filter, excludedCount: 1 }],
  });
});

it("counts a row with an impossible start date under each applied date filter", async () => {
  const unread = { ...finding, transactionId: "T12345678", approvalStatus: "Approved" as const, startDate: "02/30/2026" };
  assert.deepEqual(await search(complete([finding, unread]), {
    status: "Pending", from: "2026-07-01", through: "2026-07-31",
  }), { ...example, scannedRowCount: 2, appliedFilters: ["status", "from", "through"],
    excludedByFilter: [
      { filter: "status", excludedCount: 1 }, { filter: "from", excludedCount: 1 }, { filter: "through", excludedCount: 1 },
    ] });
});

it("still reads a UCPath start date with a year below 1000 as an earlier date", async () => {
  const old = { ...finding, startDate: "08/03/0020" };
  assert.deepEqual(await search(complete([old]), { from: "2026-07-01" }), {
    state: "filtered-no-match", source: "smart-hr", emplId, observedAt, rows: [],
    scannedRowCount: 1, appliedFilters: ["from"], excludedByFilter: [{ filter: "from", excludedCount: 1 }],
  });
});

it("counts each date bound separately when both exclude rows", async () => {
  const later = { ...finding, transactionId: "T12345678", startDate: "08/01/2026" };
  assert.deepEqual(await search(complete([finding, later]), { from: "2026-07-15", through: "2026-07-31" }), {
    state: "filtered-no-match", source: "smart-hr", emplId, observedAt, rows: [],
    scannedRowCount: 2, appliedFilters: ["from", "through"],
    excludedByFilter: [{ filter: "from", excludedCount: 1 }, { filter: "through", excludedCount: 1 }],
  });
});

it("reports an unmatched non-termination action as unknown rather than a plain absence", async () => {
  const result = await search(complete(), { action: "HIR" });
  assert.deepEqual(result, {
    state: "unknown", source: "smart-hr", emplId, observedAt, reason: "action-label-unmatched", checkInUcpath: false,
  });
});

it("distinguishes an explicitly empty scan from an unreadable search", async () => {
  assert.deepEqual(await search(complete([])), {
    state: "no-match", source: "smart-hr", emplId, observedAt, rows: [],
    scannedRowCount: 0, appliedFilters: [], excludedByFilter: [],
  });
  assert.deepEqual(await search(complete([]), { status: "Approved" }), {
    state: "filtered-no-match", source: "smart-hr", emplId, observedAt, rows: [],
    scannedRowCount: 0, appliedFilters: ["status"], excludedByFilter: [{ filter: "status", excludedCount: 0 }],
  });
  const unreadable = await search({
    state: "unreadable", emplId, observedAt, reason: "Synthetic source failure",
    diagnostic: { state: "not-attempted", cause: "not-indeterminate-settlement" },
  });
  assert.deepEqual(unreadable, {
    state: "unknown", source: "smart-hr", emplId, observedAt, reason: "unreadable", checkInUcpath: false,
  });
});

it("names Check in UCPath when an exact T-number meets an unsupported status", async () => {
  const scan = {
    state: "unreadable" as const, emplId, observedAt,
    reason: `the SS Smart HR transaction scan failed: ${ucpathUnsupportedApprovalStatusScan}`,
    diagnostic: { state: "not-attempted" as const, cause: "not-indeterminate-settlement" as const },
  };
  assert.deepEqual(await search(scan, { transactionNumber: "T1234567" }), {
    state: "unknown", source: "smart-hr", emplId, observedAt, reason: "unsupported-status", checkInUcpath: true,
  });
  assert.deepEqual(await search(scan), {
    state: "unknown", source: "smart-hr", emplId, observedAt, reason: "unsupported-status", checkInUcpath: false,
  });
});

it("refuses a capped scan, a different employee or an invalid date needed by a filter", async () => {
  const rows = Array.from({ length: 300 }, (_, index) => ({ ...finding, transactionId: `T${String(1000000 + index)}` }));
  const capped = UcpathTransactionFindingsSchema.parse({
    ...complete([]), completeness: { state: "incomplete", reason: "search-cap", reportedRowCount: 300 }, scannedRowCount: 300, rows,
  });
  const queries: Record<string, string>[] = [{}, { transactionNumber: row.transactionId }, { transactionNumber: "T1000000" }];
  for (const filters of queries) {
    assert.deepEqual(await search(capped, filters), {
      state: "unknown", source: "smart-hr", emplId, observedAt, reason: "search-cap", checkInUcpath: false,
    });
  }
  const other = UcpathTransactionFindingsSchema.parse({ ...complete([]), emplId: "10000002" });
  assert.deepEqual(await search(other), {
    state: "unknown", source: "smart-hr", emplId, observedAt, reason: "subject-mismatch", checkInUcpath: false,
  });
  const invalid = complete([{ ...finding, startDate: "02/30/2026" }]);
  assert.deepEqual(await search(invalid, { from: "2026-02-01" }), {
    state: "unknown", source: "smart-hr", emplId, observedAt, reason: "invalid-start-date", checkInUcpath: false,
  });
});

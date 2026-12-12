import assert from "node:assert/strict";
import { it } from "vitest";
import { createUcpathPersonOrgDriver } from "../../../../../src/backend/systems/ucpath/driver/interpreter.js";
import { readExactTransactionOnPage } from "../../../../../src/backend/systems/ucpath/driver/transaction-findings-operation.js";
import { readExactTransactionTask } from "../../../../../src/backend/systems/ucpath/tasks/read-exact-transaction.js";
import { EidSchema } from "../../../../../src/rules/identity/ids.js";
import { TaskError } from "../../../../../src/workflow-kit/errors.js";
import { taskFailer } from "../../../../../src/workflow-kit/task.js";
import { singleResultAutoDrillPage } from "../../../../support/helpers/ucpath-findings-page.js";

const emplId = EidSchema.parse("10203262");
const transactionNumber = "T009000001";
const otherTransaction = "T009000002";
const requested = "06/10/26 9:12:34.123456AM";
const assertCurrent = () => undefined;

it.each([
  ["Approved", "saved"],
  ["Pending", "saved"],
  ["Manually Processed", "saved"],
  ["Error", "not-saved"],
  ["Pushed Back", "not-saved"],
  ["Withdrawn", "withdrawn"],
  ["Denied", "denied"],
] as const)("reports %s from the exact detail and only opens that transaction", async (status, state) => {
  const events: string[] = [];
  const ids = [otherTransaction, transactionNumber];
  const page = singleResultAutoDrillPage({
    transactionId: transactionNumber, receiptCount: 0, coPresent: "row", resultRowTexts: ids, events,
    detailFacts: { [transactionNumber]: { approvalStatus: status, action: "TER", startDate: "07/01/2026", displayedName: "Person, Deterministic" } },
  });

  assert.deepEqual(await readExactTransactionOnPage(assertCurrent, page, { emplId, transactionNumber }),
    { state, status, savedDate: requested });
  assert.deepEqual(events.filter(event => event.startsWith("drill:")), [`drill:${transactionNumber}`]);
});

it("reports not found when the complete current list lacks the requested transaction", async () => {
  const events: string[] = [];
  const page = singleResultAutoDrillPage({ transactionId: otherTransaction, receiptCount: 0, coPresent: "row", events });

  assert.deepEqual(await readExactTransactionOnPage(assertCurrent, page, { emplId, transactionNumber }),
    { state: "transaction-not-found" });
  assert.equal(events.some(event => event.startsWith("drill:")), false);
});

it.each([
  ["a result row for another employee", /employee identity/u, "not-attempted"],
  ["a detail for another transaction", /detail.*identity/u, "not-attempted"],
  ["an unsupported approval status", /unsupported approval status/u, "not-attempted"],
  ["a search that never settles", /search rendered neither a result row/u, "captured"],
  ["a capped result list without the transaction", /300-row cap/u, "not-attempted"],
] as const)("logs the reason for %s", async (scenario, reason, diagnosticState) => {
  const wrongEmployee = singleResultAutoDrillPage({ transactionId: transactionNumber, receiptCount: 0, coPresent: "row", rowEid: "10000001" });
  const wrongDetail = singleResultAutoDrillPage({ transactionId: transactionNumber, receiptCount: 0, rereadTransactionId: otherTransaction, coPresent: "row" });
  const badStatus = singleResultAutoDrillPage({
    transactionId: transactionNumber,
    receiptCount: 0,
    coPresent: "row",
    detailFacts: { [transactionNumber]: { approvalStatus: "Portal-only status value", action: "TER", startDate: "07/01/2026", displayedName: "Person, Deterministic" } },
  });
  const settlementTimeout = singleResultAutoDrillPage({ transactionId: transactionNumber, receiptCount: 0 });
  const settlementDiagnostic = {
    state: "captured", banner: "absent", oldRowCount: 0, route: "ss-smart-hr-search",
    iframeCount: 0, errorRegionCount: 0, searchVisible: true, searchEnabled: true,
  } as const;
  const cappedIds = Array.from({ length: 300 }, (_, index) => `T${String(9000002 + index).padStart(9, "0")}`);
  const pages = {
    "a result row for another employee": wrongEmployee,
    "a detail for another transaction": wrongDetail,
    "an unsupported approval status": badStatus,
    "a search that never settles": Object.assign(settlementTimeout, { evaluate: async () => settlementDiagnostic }),
    "a capped result list without the transaction": singleResultAutoDrillPage({ transactionId: otherTransaction, receiptCount: 0, coPresent: "row", resultRowTexts: cappedIds }),
  };
  const driver = createUcpathPersonOrgDriver(assertCurrent, pages[scenario]);
  const input = { emplId, transactionNumber };
  const result = await driver.readExactTransaction(input);
  assert.equal(result.state, "unreadable");

  const logs: string[] = [];
  await assert.rejects(readExactTransactionTask.impl.run({ input, ctx: {
    driver: { ...driver, readExactTransaction: async () => result },
    signal: new AbortController().signal,
    captureScreenshot: async () => undefined,
    log: { debug: () => undefined, info: () => undefined, warn: message => { logs.push(message); } },
    fail: taskFailer(readExactTransactionTask.contract),
    recordData: () => assert.fail("unreadable transactions must not record successful data"),
  } }), (error: unknown) => {
    assert.ok(error instanceof TaskError);
    assert.equal(error.code, "unexpected-page-state");
    assert.equal(error.subject, emplId);
    assert.match(error.message, reason);
    return true;
  });
  assert.equal(logs.length, 1);
  assert.match(logs[0] ?? "", reason);
  assert.doesNotMatch(logs.join("\n"), /10000001|T00900000[12]|Portal-only status value/u);
  assert.ok("diagnostic" in result);
  assert.deepEqual(result.diagnostic, diagnosticState === "captured" ? settlementDiagnostic
    : { state: "not-attempted", cause: "not-indeterminate-settlement" });
});

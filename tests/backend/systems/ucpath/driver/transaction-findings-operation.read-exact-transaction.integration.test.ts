import assert from "node:assert/strict";
import { it } from "vitest";
import { readExactTransactionOnPage } from "../../../../../src/backend/systems/ucpath/driver/transaction-findings-operation.js";
import { EidSchema } from "../../../../../src/rules/identity/ids.js";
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
  const page = singleResultAutoDrillPage(transactionNumber, 0, undefined, "row", "none", ids, undefined, undefined, {
    events,
    detailFacts: { [transactionNumber]: { approvalStatus: status, action: "TER", startDate: "07/01/2026", displayedName: "Person, Deterministic" } },
  });

  assert.deepEqual(await readExactTransactionOnPage(assertCurrent, page, { emplId, transactionNumber }),
    { state, status, savedDate: requested });
  assert.deepEqual(events.filter(event => event.startsWith("drill:")), [`drill:${transactionNumber}`]);
});

it("reports not found when the complete current list lacks the requested transaction", async () => {
  const events: string[] = [];
  const page = singleResultAutoDrillPage(otherTransaction, 0, undefined, "row", "none", undefined, undefined, undefined, { events });

  assert.deepEqual(await readExactTransactionOnPage(assertCurrent, page, { emplId, transactionNumber }),
    { state: "transaction-not-found" });
  assert.equal(events.some(event => event.startsWith("drill:")), false);
});

it("refuses a row bound to another employee or a detail that renders another transaction", async () => {
  const wrongEmployee = singleResultAutoDrillPage(transactionNumber, 0, undefined, "row", "none", undefined, undefined, undefined,
    { rowEid: "10000001" });
  const wrongDetail = singleResultAutoDrillPage(transactionNumber, 0, otherTransaction, "row");

  for (const page of [wrongEmployee, wrongDetail]) {
    assert.deepEqual(await readExactTransactionOnPage(assertCurrent, page, { emplId, transactionNumber }), { state: "unreadable" });
  }
});

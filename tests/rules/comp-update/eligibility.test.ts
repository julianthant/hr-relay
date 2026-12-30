import assert from "node:assert/strict";
import { it } from "vitest";
import { evaluateCompensationHistory, compensationComment } from "../../../src/rules/comp-update/eligibility.js";
import { COMP_JOB, COMP_HISTORY } from "../../support/fixtures/comp-update/job-history.js";

it("starts the increase after ten full weeks and preserves unchanged position actions", () => {
  const result = evaluateCompensationHistory(COMP_JOB, [...COMP_HISTORY,
    { ...COMP_HISTORY[0], effectiveDate: "05/01/2026", sequence: 1, action: "Posn Chg", actionReason: "DTA" }], "08/03/2026");
  assert.equal(result.state, "ready");
  if (result.state !== "ready") throw new Error("expected ready");
  assert.equal(result.effectiveDate, "06/11/2026");
  assert.equal(compensationComment(result.effectiveDate), "Pay Increase to $18.25 based on 10 weeks in STDT 3 position effective 6/11/2026.");
});

it.each([
  [{ jobCode: "004919", action: "Promotion", actionReason: "PRO" }, "promotion"],
  [{ actionReason: "LAT" }, "lateral-transfer"],
  [{ positionNumber: "40012346" }, "position-changed"],
  [{ hourlyRate: 19 }, "rate-changed"],
] as const)("refuses an intervening disqualifying change %j", (change, reason) => {
  const result = evaluateCompensationHistory(COMP_JOB, [...COMP_HISTORY, { ...COMP_HISTORY[0], effectiveDate: "05/01/2026", ...change }], "08/03/2026");
  assert.equal(result.state, "ineligible");
  if (result.state === "ineligible") assert.equal(result.reason, reason);
});

it("refuses missing rates, duplicate history identities and invalid dates", () => {
  assert.throws(() => evaluateCompensationHistory(COMP_JOB, [{ ...COMP_HISTORY[0], hourlyRate: null }], "08/03/2026"));
  assert.throws(() => evaluateCompensationHistory(COMP_JOB, [...COMP_HISTORY, COMP_HISTORY[0]], "08/03/2026"));
  assert.throws(() => evaluateCompensationHistory(COMP_JOB, [{ ...COMP_HISTORY[0], effectiveDate: "02/30/2026" }], "08/03/2026"));
});

it("stops before Kronos when the effective date is in the future or the current job differs", () => {
  assert.deepEqual(evaluateCompensationHistory(COMP_JOB, COMP_HISTORY, "06/10/2026"), { state: "ineligible", reason: "future-effective-date", effectiveDate: "06/11/2026" });
  assert.equal(evaluateCompensationHistory({ ...COMP_JOB, jobCode: "004919" }, COMP_HISTORY, "08/03/2026").state, "ineligible");
});

it.each([17, 18.25, 22])("refuses a constant starting rate of %s outside the protected increase", hourlyRate => {
  const start = { ...COMP_HISTORY[0], hourlyRate };
  const result = evaluateCompensationHistory(COMP_JOB, [start, { ...start, action: "Data Change", sequence: 1 }], "08/03/2026");
  assert.equal(result.state, "ineligible");
});

it("refuses two distinct starting rows for the same job", () => {
  const second = { ...COMP_HISTORY[0], effectiveDate: "05/01/2026", action: "Rehire" };
  assert.throws(() => evaluateCompensationHistory(COMP_JOB, [...COMP_HISTORY, second], "08/03/2026"), /multiple starting rows/u);
});

import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { fieldForSpreadsheetHeader } from "../../../src/models/fields/workbook-fields.js";
import { EidSchema } from "../../../src/rules/identity/ids.js";
import { electionPlan } from "../../../src/rules/kronos/election.js";
import { PayRuleTargetSchema } from "../../../src/models/ui/new-kronos-pay-rule.js";

const emplId = EidSchema.parse("10000001");
const employee = { emplId, name: "Example, Alex", unionCode: "SX", currentPayRule: "SX-8Hol-8-CT-30", election: "CASH", alreadyUpdated: "" };

describe("New Kronos roster elections", () => {
  it.each([
    ["Employee ID", "eid"],
    ["Employee Name", "fullName"],
    ["Union Code", "roster.unionCode"],
    ["Pay Rule In UKG if applicable", "roster.ukgPayRule"],
    ["Currect Election", "roster.currentElection"],
    ["Election eff. 7/1/2026\n(CASH, CT, NONE)", "roster.july2026Election"],
    ["Timekeeping System updated eff. 7/1/26\n(Yes, N/A)", "roster.july2026Updated"],
  ])("binds the source header %s", (header, field) => {
    assert.equal(fieldForSpreadsheetHeader(header)?.id, field);
  });

  it.each(["HX", "CX", "SV", "SX", "RP"])("defaults a genuine blank to OT for %s", unionCode => {
    const plan = electionPlan({ ...employee, unionCode, election: "  " });
    assert.equal(plan.state, "change");
    assert.equal(plan.target.newPayRule, "SX-8Hol-8-OT-30");
    assert.equal(plan.target.effectiveDate, "2026-07-01");
    assert.equal(plan.target.emplId, emplId);
  });

  it.each(["RX", "TX", "K6", "ZZ", ""])("leaves blank elections alone for %s", unionCode => {
    assert.equal(electionPlan({ ...employee, unionCode, election: "" }).state, "skipped");
  });

  it.each([
    { election: "NOne" }, { election: "CACH" }, { election: "ct" }, { alreadyUpdated: " YES " },
    { currentPayRule: "" }, { currentPayRule: "N/A -CT-" }, { currentPayRule: "unrecognized" },
    { currentPayRule: "SX-CT-OT-30" }, { currentPayRule: "SX-CT-8-CT-30" },
  ])("does not propose a change for %o", override => {
    const plan = electionPlan({ ...employee, ...override });
    assert.equal(plan.state, "skipped");
    assert.ok(plan.reason);
    assert.ok(!("target" in plan));
  });

  it.each(["Cash", " Switch to Cash "])("honors explicit %s even for continuing unions", election => {
    const plan = electionPlan({ ...employee, unionCode: "K6", election });
    assert.equal(plan.state, "change");
    assert.equal(plan.target.newPayRule, "SX-8Hol-8-OT-30");
  });

  it.each(["CT", " Comp Time "])("changes only the OT segment for %s", election => {
    const plan = electionPlan({ ...employee, currentPayRule: "SX-8Hol-8-OT-30", election });
    assert.equal(plan.state, "change");
    assert.equal(plan.target.newPayRule, employee.currentPayRule);
  });

  it("rejects altered targets at the task boundary", () => {
    const plan = electionPlan(employee);
    assert.equal(plan.state, "change");
    assert.throws(() => PayRuleTargetSchema.parse({ ...plan.target, newPayRule: "SX-8Hol-8-OT-60" }));
    assert.throws(() => PayRuleTargetSchema.parse({ ...plan.target, effectiveDate: "2026-07-02" }));
    assert.throws(() => PayRuleTargetSchema.parse({ ...plan.target, newPayRule: plan.target.currentPayRule }));
  });
});

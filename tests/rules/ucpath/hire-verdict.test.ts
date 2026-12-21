import { EidSchema } from "../../../src/rules/identity/ids.js";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { UcpathCreateHire } from "../../../src/models/systems/ucpath/create-hire.js";
import { ucpathHireVerdict } from "../../../src/rules/ucpath/hire-verdict.js";
import { UcpathHireQuerySchema, UcpathHireScanSchema, UCPATH_HIRE_PROOF_EXAMPLE, ucpathHireSearchDigest, UcpathHireTargetSchema, ucpathHireKey } from "../../../src/models/ui/ucpath-hire.js";
import { OnboardingReadHirePlan } from "../../../src/models/workflows/onboarding/read-hire-plan.js";
const query = UcpathHireQuerySchema.parse({ mode: "new-hire", employee: OnboardingReadHirePlan.example.employee, expectedName: "Fixture Hire", emplId: null });
const { kind: _kind, source: _source, ...row } = UCPATH_HIRE_PROOF_EXAMPLE;
const scan = (rows: unknown[], state = "complete") => UcpathHireScanSchema.parse({ state, rows, queryDigest: ucpathHireSearchDigest(query.employee), observedAt: "2026-09-01T18:00:00.000Z", source: "ss-smart-hr-list-and-detail" });
describe("UCPath hire proof", () => {
  it("requires complete absence and binds that observation to this event key", () => {
    const verdict = ucpathHireVerdict(query, scan([])); assert.equal(verdict.state, "absent");
    assert.equal(ucpathHireVerdict(query, scan([], "incomplete")).state, "unknown");
  });
  it("accepts only an exact independently read identity, job and filing status", () => {
    for (const approvalStatus of ["Pending", "Approved", "Manually Processed"]) assert.equal(ucpathHireVerdict(query, scan([{ ...row, approvalStatus }])).state, "present");
    for (const change of [{ approvalStatus: "Denied" }, { approvalStatus: "Error" }, { approvalStatus: "Pushed Back" },
      { email: "other@example.test" }, { dob: "2000-01-15" }, { displayedName: "Different Person" }]) {
      assert.equal(ucpathHireVerdict(query, scan([{ ...row, ...change }])).state, "unknown");
    }
  });
  it("refuses multiple saved hires and a concurrent hire for a different resolved EID", () => {
    assert.equal(ucpathHireVerdict(query, scan([row, { ...row, transactionId: "T009000002" }])).state, "ambiguous");
    const rehire = UcpathHireQuerySchema.parse({ ...query, mode: "rehire", emplId: "10800000" });
    assert.equal(ucpathHireVerdict(rehire, scan([{ ...row, profileId: null, emplId: "10800001" }])).state, "unknown");
    const unresolved = ucpathHireVerdict(rehire, scan([{ ...row, profileId: null, emplId: "10800000" }]));
    assert.deepEqual(unresolved, { state: "unknown", reason: "concurrent-hire-mode-unverified", observedAt: "2026-09-01T18:00:00.000Z" });
  });
  it("refuses foreign-query absence and a different Tracker profile link", () => {
    assert.equal(ucpathHireVerdict(query, { ...scan([]), queryDigest: ucpathHireSearchDigest({ firstName: "Different", lastName: "Person" }) }).state, "unknown");
    const target = UcpathHireTargetSchema.parse({ ...query, profileId: "900001", comments: "Fixture" });
    assert.equal(ucpathHireVerdict(target, scan([{ ...row, profileId: "900003" }])).state, "unknown");
    assert.equal(ucpathHireVerdict(target, scan([row])).state, "present");
  });
  it("checks the saved hire against each request even when the permanent key is unchanged", () => {
    const { writeSafety, input, output } = UcpathCreateHire;
    const { receipt } = output.parse(UcpathCreateHire.example);
    const target = input.parse({ ...query, profileId: receipt.profileId, comments: "Fixture" });
    const changed = input.parse({ ...target, profileId: "900003" });
    const concurrent = input.parse({ ...target, mode: "rehire", profileId: null, emplId: "10800000" });
    const assigned = { ...receipt, emplId: concurrent.emplId };
    const existing = { ...assigned, profileId: null };
    const matches = writeSafety.matchesRetainedProof;
    assert.ok(matches);
    assert.equal(writeSafety.idempotency.repeat, "forbidden");
    for (const request of [changed, concurrent]) {
      assert.equal(writeSafety.idempotency.key(request), writeSafety.idempotency.key(target));
      assert.equal(matches(request, assigned), false);
    }
    assert.equal(matches(target, assigned), true);
    assert.equal(matches(concurrent, existing), false);
    assert.equal(matches(target, existing), false);
    assert.equal(matches(concurrent, { ...existing, emplId: null }), false);
    assert.equal(matches(concurrent, { ...existing, emplId: EidSchema.parse("10800001") }), false);
    assert.equal(matches(target, { ...assigned, action: "REH" }), false);
    assert.equal(output.safeParse({ receipt: target }).success, false);
    assert.equal(output.safeParse({ receipt: { ...assigned, profileId: undefined } }).success, false);
  });
  it("keeps conflicting saved hire actions and profile evidence unresolved", () => {
    const concurrent = UcpathHireQuerySchema.parse({ ...query, mode: "rehire", emplId: "10800000" });
    assert.equal(ucpathHireVerdict(query, scan([{ ...row, action: "REH" }])).state, "unknown");
    assert.equal(ucpathHireVerdict(query, scan([{ ...row, profileId: null }])).state, "unknown");
    assert.equal(ucpathHireVerdict(concurrent, scan([{ ...row, emplId: concurrent.emplId }])).state, "unknown");
  });
  it("retains the permanent event key when a new hire later has a resolved EID", () => {
    assert.equal(ucpathHireKey(query), ucpathHireKey({ ...query, mode: "rehire", emplId: EidSchema.parse("10800000") }));
    assert.notEqual(ucpathHireKey(query), ucpathHireKey({ ...query, employee: { ...query.employee, effectiveDate: "09/12/2026" } }));
  });

});

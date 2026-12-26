import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { UcpathCreateHire } from "../../../src/models/systems/ucpath/create-hire.js";
import { UcpathHireScanSchema, UCPATH_HIRE_PROOF_EXAMPLE, ucpathHireKey, ucpathHireSearchDigest, type UcpathHireQuery } from "../../../src/models/ui/ucpath-hire.js";
import { OnboardingReadWritePlan } from "../../../src/models/workflows/onboarding/read-write-plan.js";
import { OnboardingReadOtherHires } from "../../../src/models/workflows/onboarding/read-other-hires.js";
import { readOtherHires } from "../../../src/rules/onboarding/other-hires.js";
import { DateOnlySchema } from "../../../src/rules/identity/ids.js";
import { hireBlocksAnother } from "../../../src/rules/ucpath/hire-person.js";
import { ucpathHireVerdict } from "../../../src/rules/ucpath/hire-verdict.js";

const { hire } = OnboardingReadWritePlan.example;
const other = (change: Partial<UcpathHireQuery["employee"]>) => ({ ...hire,
  employee: { ...hire.employee, email: "other@example.test", effectiveDate: "09/12/2026", ...change } });
const evidence = (earlier: typeof hire, subjectNameMatches?: boolean, storedInputs: readonly unknown[] = [{ hire: earlier }]) =>
  ({ idempotencyKey: ucpathHireKey(earlier), storedInputs, subjectNameMatches });
const { kind: _kind, source: _source, ...finding } = UCPATH_HIRE_PROOF_EXAMPLE;
const scan = UcpathHireScanSchema.parse({ state: "complete", observedAt: "2026-09-01T12:00:00.000Z", source: "ss-smart-hr-list-and-detail",
  queryDigest: ucpathHireSearchDigest(hire.employee),
  rows: [{ ...finding, email: hire.employee.email, dob: hire.employee.dob, positionNumber: hire.employee.positionNumber, effectiveDate: "09/25/2026" }] });

describe("hire person", () => {
  it("declares that a finished hire is never repeated", () => {
    assert.equal(UcpathCreateHire.writeSafety.idempotency.repeat, "forbidden");
  });

  it("matches the same name and birth date under another email and date", () => {
    assert.equal(hireBlocksAnother(hire, evidence(other({}))), true);
  });

  it("keeps two people with one name apart by birth date", () => {
    assert.equal(hireBlocksAnother(hire, evidence(other({ dob: DateOnlySchema.parse(hire.employee.dob.replace(/\d$/u, "9")), ssn: null }), true)), false);
  });

  it.each([[true, true], [false, false], [undefined, true]])("without a checkpoint and with name match %s decides %s", (nameMatches, expected) => {
    assert.equal(hireBlocksAnother(hire, evidence(other({}), nameMatches, [])), expected);
  });

  it("refuses on an equal email without a checkpoint", () => {
    assert.equal(hireBlocksAnother(hire, evidence(other({ email: hire.employee.email }), false, [])), true);
  });

  it("uses the name digest when a matching write plan has an invalid birth date", () => {
    const earlier = other({ ssn: null });
    const damaged = { ...earlier, employee: { ...earlier.employee, dob: "" } };
    assert.equal(hireBlocksAnother(hire, evidence(earlier, true, [{ hire: damaged }])), true);
  });

  it("uses the key email even when the saved proof and name differ without a checkpoint", () => {
    const saved = { proof: { ...finding, displayedName: "Other Person", email: "other@example.test" } };
    assert.equal(hireBlocksAnother(hire, { ...evidence(hire, false, []), saved }), true);
  });

  it("blocks on an equal birth date alone while the earlier hire is unresolved", () => {
    const jon = other({ firstName: "Jon", lastName: "Sample", ssn: null });
    const john = { ...hire, expectedName: "John Sample", employee: { ...hire.employee, firstName: "John", lastName: "Sample", ssn: "123456789" } };
    assert.equal(hireBlocksAnother(john, evidence(jon)), true);
  });

  it.each([
    ["Jon", "Sample", "Jon Sample", true],
    ["Jon", "Sample", "Sample, Jon", true],
    ["John", "Example", "John Quinn Example", true],
    ["John", "Example", "Example, John Quinn", true],
    ["Avery", "Example", "Avery Example", false],
    ["Avery", "Example", "Example, Avery", false],
  ])("compares John Sample with a saved %s %s shown as %s on one birth date", (firstName, lastName, displayedName, expected) => {
    const john = { ...hire, expectedName: "John Sample", employee: { ...hire.employee, firstName: "John", lastName: "Sample" } };
    const earlier = other({ firstName, lastName, ssn: null });
    const saved = { proof: { ...finding, displayedName, email: earlier.employee.email, dob: hire.employee.dob } };
    assert.equal(hireBlocksAnother(john, { ...evidence(earlier), saved }), expected);
    assert.equal(hireBlocksAnother(john, { ...evidence(earlier, false, []), saved }), expected);
  });

  it("matches the stored name of a saved hire when UCPath shows another one", () => {
    const john = { ...hire, employee: { ...hire.employee, firstName: "John", lastName: "Sample" } };
    const saved = { proof: { ...finding, displayedName: "Avery Example", email: "other@example.test" } };
    assert.equal(hireBlocksAnother(john, { ...evidence(other({ firstName: "Jon", lastName: "Sample", ssn: null })), saved }), true);
  });

  it("blocks after a saved hire of the person until its transaction was reviewed", () => {
    const earlier = { ...evidence(other({})), saved: { proof: finding } };
    assert.equal(hireBlocksAnother(hire, earlier), true);
    assert.equal(hireBlocksAnother({ ...hire, reviewedTransactionIds: ["T009000009"] }, earlier), true);
    assert.equal(hireBlocksAnother({ ...hire, reviewedTransactionIds: [finding.transactionId] }, earlier), false);
  });

  it("blocks after a saved hire without a readable transaction ID", () => {
    const { transactionId, ...unreadable } = finding;
    assert.equal(hireBlocksAnother({ ...hire, reviewedTransactionIds: [transactionId] }, { ...evidence(other({})), saved: { proof: unreadable } }), true);
  });

  it("compares a hire found in UCPath by its proof", () => {
    const found = (change: Partial<typeof finding>) => ({ ...evidence(other({}), undefined, []), saved: { proof: { ...finding, ...change } } });
    assert.equal(hireBlocksAnother(hire, found({})), true);
    assert.equal(hireBlocksAnother(hire, found({ email: "other@example.test", displayedName: "Someone Else" })), false);
  });

  it("never reads another transaction of the person as absent until it was reviewed", () => {
    assert.equal(ucpathHireVerdict(hire, scan).state, "unknown");
    assert.equal(ucpathHireVerdict({ ...hire, reviewedTransactionIds: [finding.transactionId] }, scan).state, "absent");
  });

  it("opens the review for a settled person only when another transaction exists", () => {
    const input = { employee: hire.employee, match: { hits: [], confirmed: [], dropped: [] },
      subject: { state: "existing-person" as const, matchedBy: "name-dob-ssn" as const, person: { emplId: "10000001", name: "Fixture Hire" } } };
    const read = (findings: typeof scan) => readOtherHires(OnboardingReadOtherHires.input.parse({ ...input, findings }));
    assert.equal(read(scan).review, "needed");
    assert.equal(read({ ...scan, rows: [] }).review, "not-needed");
  });
});

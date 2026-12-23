import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { UcpathCreateHire } from "../../../src/models/systems/ucpath/create-hire.js";
import { UcpathHireScanSchema, UCPATH_HIRE_PROOF_EXAMPLE, ucpathHireKey, ucpathHireSearchDigest, type UcpathHireQuery } from "../../../src/models/ui/ucpath-hire.js";
import { OnboardingReadWritePlan } from "../../../src/models/workflows/onboarding/read-write-plan.js";
import { OnboardingReadOtherHires } from "../../../src/models/workflows/onboarding/read-other-hires.js";
import { readOtherHires } from "../../../src/rules/onboarding/other-hires.js";
import { mayBeSameHirePerson } from "../../../src/rules/ucpath/hire-person.js";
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
    assert.equal(mayBeSameHirePerson(hire, evidence(other({}))), true);
  });

  it("keeps two people with one name apart by birth date", () => {
    assert.equal(mayBeSameHirePerson(hire, evidence(other({ dob: hire.employee.dob.replace(/\d$/u, "9"), ssn: null }), true)), false);
  });

  it.each([[true, true], [false, false], [undefined, true]])("without a checkpoint and with name match %s decides %s", (nameMatches, expected) => {
    assert.equal(mayBeSameHirePerson(hire, evidence(other({}), nameMatches, [])), expected);
  });

  it("refuses on an equal email without a checkpoint", () => {
    assert.equal(mayBeSameHirePerson(hire, evidence(other({ email: hire.employee.email }), false, [])), true);
  });

  it("never reads another transaction of the person as absent until it was reviewed", () => {
    assert.equal(ucpathHireVerdict(hire, scan).state, "unknown");
    assert.equal(ucpathHireVerdict({ ...hire, reviewedTransactionIds: [finding.transactionId] }, scan).state, "absent");
  });

  it("opens the review for a settled person only when another transaction exists", () => {
    const input = { employee: hire.employee, match: { hits: [], confirmed: [], dropped: [] },
      subject: { state: "existing-person" as const, matchedBy: "name-dob-ssn" as const, person: { emplId: "10000001", name: "Fixture Hire" } } };
    const read = (findings: typeof scan) => readOtherHires(OnboardingReadOtherHires.input.parse({ ...input, findings }));
    assert.equal(read(scan).review, "required");
    assert.equal(read({ ...scan, rows: [] }).review, "not-required");
  });
});

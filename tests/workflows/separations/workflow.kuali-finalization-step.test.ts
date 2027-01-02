import { describe, expect, it } from "vitest";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import {
  separationsDescriptor,
  separationsKualiFinalizationDescriptor,
  separationsModule,
} from "../../support/helpers/registered-workflows.js";

const stepKey = "kuali-finalization";

describe("Separations Kuali finalization step", () => {
  it("keeps the composed step and standalone proof node order", () => {
    const step = separationsDescriptor.timeline.find(({ key }) => key === stepKey);
    expect(step?.nodes.map(({ id }) => id)).toEqual(["receipt-job", "filing-presence", "finalize-kuali"]);
    expect(separationsKualiFinalizationDescriptor.nodes.map(({ id }) => id)).toEqual([
      "job-summary",
      "name-search",
      "department-option",
      "comparison",
      "identity-approval",
      "approval",
      "filing-presence",
      "finalize-kuali",
    ]);
  });

  it("requires no manual facts or replacement outputs to skip finalization", () => {
    expect(separationsDescriptor.stepOmissions.find(({ step }) => step === stepKey)).toEqual({
      step: "kuali-finalization",
      form: { fields: [] },
      produces: {},
      skips: ["receipt-job", "filing-presence", "finalize-kuali"],
      skipsGatesAndTransactions: true,
    });
  });

  it("keeps the field keys and sources shown in the operator review", () => {
    const step = separationsDescriptor.timeline.find(({ key }) => key === stepKey);
    expect(step?.operatorFields?.map(({ label, sources }) => ({ label, sources }))).toEqual([
      { label: "UCPath transaction", sources: [{ nodeId: "filing-presence", kind: "output", fieldPath: "transactionId" }] },
      { label: "Approval status", sources: [{ nodeId: "filing-presence", kind: "output", fieldPath: "approvalStatus" }] },
    ]);

    const group = separationsModule.definition.steps.find(([group]) => group.key === stepKey)?.[0];
    const fields = group?.review?.pages.flatMap(({ fields }) => fields);
    expect(fields?.map(({ id, source: { origin, read, chain } }) => [
      id,
      origin,
      read && [read.stepKey, read.page, read.field],
      chain.map(({ label }) => label),
    ])).toEqual([
      ["ucpath-transaction", "UCPath", ["kuali-finalization", "SS Smart HR transaction detail", "UCPath transaction"], []],
      ["approval-status", "UCPath", ["kuali-finalization", "SS Smart HR transaction detail", "Approval status"], []],
      ["kuali-document-department", "Matched department option", ["identity-check", "Workforce Job Summary", "Kuali department option"], []],
      ["kuali-document-payroll-title-code", "UCPath employment", undefined, []],
      ["kuali-document-payroll-title", "UCPath employment", ["identity-check", "Workforce Job Summary", "Payroll title"], []],
      ["kuali-document-timekeeper-name", "Configured timekeeper", undefined, []],
      ["kuali-document-last-day-worked", "Reconciled separation dates", ["kronos-timecard", "Timecard", "Last day worked"], []],
      ["kuali-document-separation-date", "Reconciled separation dates", ["kronos-timecard", "Timecard", "Separation date"], []],
      ["kuali-document-termination-effective-date", "Reconciled separation dates and UCPath receipt",
        ["ucpath-transaction", "SS Smart HR transaction detail", "Effective date"], []],
      ["kuali-document-transaction-number", "Verified UCPath receipt", ["ucpath-transaction", "SS Smart HR transaction detail", "Transaction number"], []],
      ["kuali-document-timekeeper-comments", "Existing comments and filing details", undefined, ["Existing Kuali comments", "Filing details"]],
      ["kuali-document-request-acknowledged", "Workflow rule", undefined, []],
      ["kuali-document-termination-template-submitted", "Workflow rule", undefined, []],
      ["kuali-document-final-pay", "Workflow rule", undefined, []],
    ]);
  });

  it("keeps the proof input shape and refuses a malformed transaction number", () => {
    const { input, canonicalInput } = separationsKualiFinalizationDescriptor;
    const valid = {
      actionId: "abcd".repeat(6),
      documentNumber: "3000001",
      employeeName: "Exampleperson",
      emplId: "10000001",
      emplIdSource: "document-eid",
      documentEid: { state: "present", value: "10000001" },
      ucpathDeptId: { state: "present", value: "000001" },
      ucpathDepartment: { state: "present", value: "Example Department" },
      observedDepartmentOptions: ["000001 - Example Department"],
      payrollTitleCode: "000001",
      payrollTitle: "Fixture analyst",
      timekeeperName: "Fixture Timekeeper",
      lastDayWorked: "04/25/2031",
      separationDate: "04/26/2031",
      terminationEffectiveDate: "04/27/2031",
      transactionNumber: "T000000001",
      transactionApprovalStatus: "Pending",
      timekeeperComments: "Verified filing for the fixture document.",
      observedExistingComments: "",
    };
    expect(input.parse(valid)).toEqual(valid);
    expect(input.safeParse({ ...valid, transactionNumber: "123456" }).error?.issues)
      .toMatchObject([{ path: ["transactionNumber"] }]);
    expect(deriveSchemaHash(input, "input")).toBe("3582417c2a7db55076d490dcc29e9fff55609ca4b2e5228fd38acd2bcd4e1269");
    expect(deriveSchemaHash(canonicalInput, "output")).toBe("d881b2db363e3d2061b3729ade8bc59b22c95972c6a33ca22ab676be3b1bbc52");
  });
});

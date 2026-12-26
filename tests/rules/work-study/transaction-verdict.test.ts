import { describe, expect, it, vi } from "vitest";
import { createDeterministicUcpathPersonOrgDriver } from "../../../src/backend/systems/ucpath/driver/fake.js";
import { matchPayPathWorkStudyTask } from "../../../src/backend/systems/ucpath/tasks/match-paypath-work-study.js";
import { workStudyPrewriteVerdict, workStudySavedVerdict } from "../../../src/rules/work-study/transaction-verdict.js";
import { UcpathPayPathWorkStudyTargetSchema } from "../../../src/models/ui/ucpath-paypath.js";
import { UcpathTransactionFindingsSchema, type UcpathTransactionFindings } from "../../../src/models/ui/ucpath-transaction-findings.js";

const target = UcpathPayPathWorkStudyTargetSchema.parse({
  emplId: "10000001", expectedName: "Lee, Jordan", positionNumber: "40012345", effectiveDate: "08/03/2026",
  positionChangeReason: "JRL", positionPool: "F",
  comments: "Updated pool id to F per work study award 08/03/2026",
});
const row = (overrides: Readonly<Record<string, string>> = {}) => ({
  transactionId: "T002209631", emplId: "10000001", action: "Data Chg", approvalStatus: "Pending", startDate: "08/03/2026",
  displayedName: "Lee, Jordan", submittedAt: "08/03/26 10:15:00.000000AM", detailVerified: true, ...overrides,
});
const findings = (rows: readonly ReturnType<typeof row>[]): UcpathTransactionFindings => UcpathTransactionFindingsSchema.parse({
  state: "read", emplId: "10000001", rows, scannedRowCount: rows.length, completeness: { state: "complete", reportedRowCount: rows.length },
  observedAt: "2026-08-03T18:00:00.000Z", source: "ss-smart-hr-list-and-detail",
});

const unreadable = UcpathTransactionFindingsSchema.parse({ state: "unreadable", emplId: "10000001", reason: "grid did not settle",
  diagnostic: { state: "not-attempted", cause: "not-indeterminate-settlement" }, observedAt: "2026-08-03T18:00:00.000Z" });

function cappedFindings(firstDate: string) {
  const rows = Array.from({ length: 300 }, (_, index) => row({ transactionId: `T${String(1_000_000 + index)}`, startDate: index === 0 ? firstDate : "07/01/2026" }));
  return UcpathTransactionFindingsSchema.parse({ state: "read", emplId: "10000001", rows, scannedRowCount: 300,
    completeness: { state: "incomplete", reason: "search-cap", reportedRowCount: 300 }, observedAt: "2026-08-03T18:00:00.000Z", source: "ss-smart-hr-list-and-detail" });
}

const corrected = { ...target, originalDate: "08/01/2026" };

function correctionReads() {
  return [
    ...[corrected.originalDate, corrected.effectiveDate].flatMap(startDate => [
      findings([row({ startDate })]), findings([row({ startDate, action: "Hire" })]), findings([row({ startDate, approvalStatus: "Denied" })]),
    ]),
    unreadable, cappedFindings("07/01/2026"),
  ];
}

function context(read: UcpathTransactionFindings, driver = createDeterministicUcpathPersonOrgDriver()) {
  return {
    driver: { ...driver, readTransactionFindings: vi.fn(async () => read) },
    signal: new AbortController().signal, captureScreenshot: async () => undefined, recordData: () => undefined,
    log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
    fail: (code: string): never => { throw new Error(code); },
  };
}

const clearReads = [findings([]), findings([row({ startDate: "07/01/2026" })])];
const wrongSubject = findings([row({ displayedName: "Other, Person", startDate: corrected.originalDate })]);

it("refuses a transaction on the original date when probing a corrected filing", async () => {
  for (const read of correctionReads()) {
    const ctx = context(read);
    await expect(matchPayPathWorkStudyTask.impl.run({ input: corrected, ctx })).resolves.toMatchObject({ state: "unknown" });
    expect(ctx.driver.readTransactionFindings).toHaveBeenCalledTimes(1);
  }
  for (const read of clearReads) {
    const ctx = context(read);
    const verdict = await matchPayPathWorkStudyTask.impl.run({ input: corrected, ctx });
    expect(verdict.state).toBe("absent");
    expect(verdict).toEqual(workStudyPrewriteVerdict(target, read));
    expect(verdict).not.toEqual(workStudyPrewriteVerdict({ ...target, effectiveDate: corrected.originalDate }, read));
    expect(ctx.driver.readTransactionFindings).toHaveBeenCalledTimes(1);
  }
  await expect(matchPayPathWorkStudyTask.impl.run({ input: corrected, ctx: context(wrongSubject) })).rejects.toThrow("subject-mismatch");
});

it("checks both dates before offering a corrected assignment for review", async () => {
  const { readWorkStudyAssignmentTask } = await import("../../../src/backend/systems/ucpath/tasks/read-work-study-assignment.js");
  const { workStudyJourneyDrivers } = await import("../../support/fixtures/work-study-drivers.js");
  const input = { ...target, effectiveDate: corrected.originalDate, preview: true };
  const run = async (read: UcpathTransactionFindings) => {
    const ctx = context(read, workStudyJourneyDrivers(false).ucpath());
    try {
      return await readWorkStudyAssignmentTask.impl.run({ input, ctx });
    } finally {
      expect(ctx.driver.readTransactionFindings).toHaveBeenCalledTimes(1);
    }
  };
  for (const read of correctionReads()) await expect(run(read)).rejects.toThrow("work-study-date");
  for (const read of clearReads) {
    expect(await run(read)).toMatchObject({ requestedDate: corrected.originalDate, hireDate: target.effectiveDate, correction: true });
  }
  await expect(run(wrongSubject)).rejects.toThrow("subject-mismatch");
});

it("after the Save, proves the filed transaction from the one work-study row on the effective date", () => {
  expect(workStudySavedVerdict(target, findings([row(), row({ transactionId: "T002209000", startDate: "07/01/2026" })]))).toEqual({
    state: "present", proof: {
      kind: "ucpath-paypath-work-study", emplId: "10000001", effectiveDate: "08/03/2026", transactionId: "T002209631",
      action: "Data Chg", approvalStatus: "Pending", displayedName: "Lee, Jordan", source: "ss-smart-hr-detail-read",
    },
  });
  for (const status of ["Approved", "Manually Processed"]) {
    expect(workStudySavedVerdict(target, findings([row({ approvalStatus: status })])).state).toBe("present");
  }
  expect(workStudySavedVerdict(target, findings([row({ action: "Hire" })])).state).toBe("unknown");
  expect(workStudySavedVerdict(target, findings([row(), row({ transactionId: "T002209632", action: "Hire" })])).state).toBe("unknown");
  expect(workStudySavedVerdict(target, findings([row(), row({ transactionId: "T002209632" })])).state).toBe("ambiguous");
  for (const status of ["Denied", "Error", "Pushed Back"]) {
    expect(workStudySavedVerdict(target, findings([row({ approvalStatus: status })])).state).toBe("unknown");
  }
  expect(workStudySavedVerdict(target, cappedFindings(target.effectiveDate)).state).toBe("unknown");
  expect(workStudySavedVerdict(target, unreadable).state).toBe("unknown");
});

it("is absent, bound to the business key, only when no transaction of any kind carries the effective date", () => {
  const verdict = workStudySavedVerdict(target, findings([row({ startDate: "07/01/2026" }), row({ transactionId: "T002209632", action: "Terminatn", startDate: "06/30/2026" })]));
  expect(verdict.state).toBe("absent");
  const other = workStudySavedVerdict({ ...target, effectiveDate: "09/01/2026" }, findings([]));
  expect(verdict.state === "absent" && other.state === "absent" && verdict.evidence.idempotencyKeyDigest !== other.evidence.idempotencyKeyDigest).toBe(true);
  expect(verdict.state === "absent" && other.state === "absent" && verdict.evidence.queryDigest !== other.evidence.queryDigest).toBe(true);
});

it.each([
  ["a transaction of another kind", [row({ action: "Terminatn" })]],
  ["a work-study row beside another transaction", [row(), row({ transactionId: "T002209632", action: "Hire" })]],
])("is unknown, never absent or filed, when the effective date shows %s", (_name, rows) => {
  expect(workStudySavedVerdict(target, findings(rows)).state).toBe("unknown");
});

it("is ambiguous when two work-study rows carry the effective date", () => {
  const verdict = workStudySavedVerdict(target, findings([row(), row({ transactionId: "T002209632" })]));
  expect(verdict.state === "ambiguous" && verdict.matches).toBe(2);
});

it.each(["Denied", "Error", "Pushed Back"])("leaves a %s work-study row on the effective date unknown rather than absent or filed", status => {
  expect(workStudySavedVerdict(target, findings([row({ approvalStatus: status })])).state).toBe("unknown");
});

it("is unknown when the transaction search is unreadable or capped", () => {
  expect(workStudySavedVerdict(target, unreadable).state).toBe("unknown");
  expect(workStudyPrewriteVerdict(target, unreadable).state).toBe("unknown");
  const capped = cappedFindings("07/01/2026");
  expect(workStudySavedVerdict(target, capped).state).toBe("unknown");
});

describe("before any Save", () => {
  it("is absent, bound to the business key, only when no transaction of any kind carries the effective date", () => {
    const verdict = workStudyPrewriteVerdict(target, findings([row({ startDate: "07/01/2026" })]));
    expect(verdict.state).toBe("absent");
    expect(verdict.state === "absent" && verdict.evidence.idempotencyKeyDigest).toEqual(
      (() => { const other = workStudySavedVerdict(target, findings([])); return other.state === "absent" && other.evidence.idempotencyKeyDigest; })());
  });

  it.each([
    ["a filed work-study row", [row()]],
    ["a transaction of another kind", [row({ action: "Terminatn" })]],
    ["a denied work-study row", [row({ approvalStatus: "Denied" })]],
  ])("refuses (unknown) when the effective date already shows %s, never taking it as this person's filing", (_name, rows) => {
    expect(workStudyPrewriteVerdict(target, findings(rows)).state).toBe("unknown");
  });

  it("is unknown when the transaction search is capped", () => {
    const capped = cappedFindings("07/01/2026");
    expect(workStudyPrewriteVerdict(target, capped).state).toBe("unknown");
  });
});

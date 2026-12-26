import { expect, it } from "vitest";
import { AssignmentSchema, ReadWorkStudyAssignment, WorkStudyDateDecision } from "../../../src/models/systems/ucpath/read-work-study-assignment.js";
import { activeAssignment, dateApproved, dateEvidence, monthWindow, resolveWorkStudyDate, verifiedClockIn } from "../../../src/rules/work-study/eligibility.js";
import { workStudyDrivers } from "../../support/fixtures/work-study-drivers.js";
import { deterministicPayPathOperations } from "../../../src/backend/systems/ucpath/driver/paypath-fake.js";

const job = AssignmentSchema.parse(ReadWorkStudyAssignment.example);
const drivers = workStudyDrivers(deterministicPayPathOperations({}));
const window = monthWindow(job.observedAt);

it("uses Pacific midnight across the year boundary and daylight saving time", () => {
  expect(monthWindow("2027-01-01T07:59:59.000Z")).toEqual({ rangeStart: "12/01/2026", rangeEnd: "12/31/2026" });
  expect(monthWindow("2027-01-01T08:00:00.000Z").rangeStart).toBe("01/01/2027");
  expect(monthWindow("2026-08-01T06:59:59.000Z").rangeEnd).toBe("07/31/2026");
  expect(monthWindow("2026-08-01T07:00:00.000Z").rangeEnd).toBe("08/01/2026");
});

it("requires one active row for the reviewed employee, name and position", async () => {
  const result = await drivers.ucpath().searchPersonOrg({ kind: "by-eid", emplId: job.emplId }, "work-study");
  const row = result.results[0];
  const target = { ...job, effectiveDate: job.requestedDate, comments: "Award", positionPool: "F", positionChangeReason: "JRL" } as const;
  expect(activeAssignment([row], target)?.emplRecord).toBe("0");
  const other = { ...row, emplRecord: "1", positionNumber: "40000002" };
  for (const termination of [{ terminationDate: "08/02/2026" }, { terminationDate: "loading" }, { terminationReason: "Resigned" }]) {
    expect(activeAssignment([{ ...row, ...termination }, other], target)).toBeUndefined();
    expect(activeAssignment([row, { ...other, ...termination }], target)?.emplRecord).toBe("0");
  }
  for (const rows of [[row, row], [{ ...row, hrStatus: "Inactive" }], [{ ...row, positionNumber: "40000002" }],
    [{ ...row, name: "Another Person" }], [{ ...row, emplRecord: "" }], [{ ...row, employeeStatus: "unknown" as const }]]) {
    expect(activeAssignment(rows, target)).toBeUndefined();
  }
});

it("refuses Out-only, wrong subject, incomplete range, stale month and impossible dates", async () => {
  const read = await drivers["new-kronos"]().readSeparationTimecard({ employeeId: job.emplId, ...window });
  expect(verifiedClockIn(job, read)).toBe(job.requestedDate);
  for (const inPunchDates of [undefined, [], ["07/31/2026"], ["08/04/2026"], ["08/02/2026"], ["08/32/2026"]]) {
    expect(verifiedClockIn(job, { ...read, grid: { ...read.grid, inPunchDates, punchDates: [...read.grid.punchDates, ...(inPunchDates ?? [])] } })).toBeUndefined();
  }
  expect(verifiedClockIn(job, { ...read, grid: { ...read.grid, daysCovered: 2 } })).toBeUndefined();
  expect(verifiedClockIn(job, { ...read, range: { ...read.range, observedStart: "07/01/2026" } })).toBeUndefined();
  expect(verifiedClockIn(job, { ...read, subject: { ...read.subject, observedEmployeeId: "10000002" } })).toBeUndefined();
  expect(verifiedClockIn(job, { ...read, subject: { ...read.subject, observedDisplayName: "Other Person" } })).toBeUndefined();
  expect(verifiedClockIn({ ...job, hireDate: "08/04/2026" }, read)).toBeUndefined();
});

it("accepts only a specific date rejection and binds approval to both dates and the assignment", () => {
  const requestedDate = "08/01/2026", hireDate = "08/03/2026";
  const alert = "Effective date precedes the position's first effective date.";
  expect(resolveWorkStudyDate(requestedDate, hireDate, { alert })).toBeUndefined();
  expect(resolveWorkStudyDate(requestedDate, hireDate, { alert, historyDate: hireDate })?.source).toBe("job-history");
  for (const message of ["Other error 08/03/2026", "Effective date precedes most recent hire date: 02/30/2026",
    "Effective date precedes most recent hire date: 08/03/2026 or 08/04/2026"]) {
    expect(resolveWorkStudyDate(requestedDate, "", { alert: message })).toBeUndefined();
  }
  const changed = AssignmentSchema.parse({ ...job, requestedDate, hireDate, correction: true, source: "job-history" });
  const approval = WorkStudyDateDecision.parse({ decision: "continue", evidenceDigest: dateEvidence(changed) });
  expect(dateApproved(changed, approval)).toBe(true);
  expect(dateApproved(changed)).toBe(false);
  for (const patch of [{ emplRecord: "1" }, { positionNumber: "40000002" }, { hireDate: "08/02/2026" }, { requestedDate: "07/31/2026" }]) {
    expect(dateApproved({ ...changed, ...patch }, approval)).toBe(false);
  }
});

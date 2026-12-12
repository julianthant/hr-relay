import type { LocalDate } from "../../../../rules/identity/ids.js";
import { UcpathJobRowSchema } from "../../../../models/ui/ucpath-job-summary.js";
import type { UcpathJobCell, UcpathJobRow } from "../../../../models/ui/ucpath-job-summary.js";
import type { FrozenGrid } from "./workforce-job-summary-operation.js";

const US_DATE = /^(\d{2})\/(\d{2})\/(\d{4})$/u;
export const DIGITS = /^\d+$/u;
export const POSITION_NUMBER = /^\d{7,8}$/u;
export const JOB_CODE = /^\d{6}$/u;
export const BUSINESS_UNIT = /^[A-Z]{4,5}\d?$/u;

export const WORK_LOCATION = { position: 0, deptId: 3, department: 4, businessUnit: 6, minCells: 7 } as const;

const JOB_INFORMATION = { jobCode: 0, jobTitle: 1, minCells: 2 } as const;

const LEFT = { emplRecord: 1, effectiveDate: 2, seq: 3, minCells: 4 } as const;

export interface JobSummaryGridRow {
  readonly gridIndex: number;
  readonly emplRecord: string;
  readonly effectiveDate: string;
  readonly seq: number;
  readonly workLocation: readonly string[];
  readonly jobInformation: readonly string[];
}

function dateKey(usDate: string): number {
  const match = US_DATE.exec(usDate);
  if (match === null) throw new Error(`Workforce Job Summary date ${JSON.stringify(usDate)} is not MM/DD/YYYY`);
  return Number(match[3]) * 10_000 + Number(match[1]) * 100 + Number(match[2]);
}

function localDateKey(date: LocalDate): number {
  return Number(date.replaceAll("-", ""));
}

export function sameRows(a: readonly (readonly string[])[], b: readonly (readonly string[])[]): boolean {
  return a.length === b.length && a.every((row, index) => row.join("\u0000") === (b[index] ?? []).join("\u0000"));
}

export function pairJobSummaryGrid(workLocation: FrozenGrid, jobInformation: FrozenGrid): JobSummaryGridRow[] {
  if (workLocation.left.length === 0) throw new Error("Workforce Job Summary rendered no rows in its frozen grid");
  for (const [label, grid] of [["Work Location", workLocation], ["Job Information", jobInformation]] as const) {
    if (grid.left.length !== grid.right.length) {
      throw new Error(
        `Workforce Job Summary ${label} grid has ${String(grid.left.length)} frozen row(s) but `
        + `${String(grid.right.length)} column row(s); refusing to pair dates with the wrong job rows`,
      );
    }
  }
  if (!sameRows(workLocation.left, jobInformation.left)) {
    throw new Error("Workforce Job Summary Work Location and Job Information list different effective-dated rows");
  }
  return workLocation.left.map((left, gridIndex) => {
    const emplRecord = left[LEFT.emplRecord] ?? "";
    const effectiveDate = left[LEFT.effectiveDate] ?? "";
    const seq = left[LEFT.seq] ?? "";
    if (left.length < LEFT.minCells || !DIGITS.test(emplRecord) || !US_DATE.test(effectiveDate) || !DIGITS.test(seq)) {
      throw new Error(
        `Workforce Job Summary frozen row ${String(gridIndex)} is not Org Relationship, Empl Record, Effective Date, Seq `
        + `(${String(left.length)} cells); the frozen layout moved`,
      );
    }
    return {
      gridIndex,
      emplRecord,
      effectiveDate,
      seq: Number(seq),
      workLocation: workLocation.right[gridIndex] ?? [],
      jobInformation: jobInformation.right[gridIndex] ?? [],
    };
  });
}

export function pickRowInEffect(rows: readonly JobSummaryGridRow[], asOf: LocalDate | undefined): JobSummaryGridRow {
  const keyed = rows.map((row) => ({ row, key: dateKey(row.effectiveDate) }));
  const later = (a: typeof keyed[number], b: typeof keyed[number]) =>
    b.key !== a.key ? b.key > a.key : b.row.seq !== a.row.seq ? b.row.seq > a.row.seq : b.row.gridIndex > a.row.gridIndex;
  const latest = (candidates: typeof keyed) => candidates.reduce((a, b) => (later(a, b) ? b : a));
  if (keyed.length === 0) throw new Error("Workforce Job Summary has no rows to pick from");
  if (asOf === undefined) return latest(keyed).row;
  const cutoff = localDateKey(asOf);
  const onOrBefore = keyed.filter(({ key }) => key <= cutoff);
  if (onOrBefore.length > 0) return latest(onOrBefore).row;
  throw new Error(`Workforce Job Summary has no row in effect on ${asOf}`);
}

function cell(raw: string | undefined, label: string): UcpathJobCell {
  const value = (raw ?? "").trim();
  return value.length === 0
    ? { state: "absent", reason: `the Workforce Job Summary ${label} cell rendered empty` }
    : { state: "present", value };
}

export const STATUS_NOT_SHOWN: UcpathJobCell = {
  state: "absent",
  reason: "Workforce Job Summary opened the only employment record directly, and its detail page shows no status",
};

const NOT_READ_FROM_WORKFORCE_JOB_SUMMARY = (label: string): UcpathJobCell => ({
  state: "absent",
  reason: `Workforce Job Summary has no verified ${label} column, so this read does not report it`,
});

export function deriveWorkforceJobRow(
  picked: JobSummaryGridRow,
  hrStatus: UcpathJobCell,
  rowIndex: number,
): UcpathJobRow {
  const location = picked.workLocation;
  const job = picked.jobInformation;
  const where = `empl record ${picked.emplRecord}, effective ${picked.effectiveDate}`;
  if (location.length < WORK_LOCATION.minCells) {
    throw new Error(`Workforce Job Summary Work Location row (${where}) has ${String(location.length)} cells; the column layout moved`);
  }
  if (job.length < JOB_INFORMATION.minCells) {
    throw new Error(`Workforce Job Summary Job Information row (${where}) has ${String(job.length)} cells; the column layout moved`);
  }
  const position = (location[WORK_LOCATION.position] ?? "").trim();
  if (position.length > 0 && !POSITION_NUMBER.test(position)) {
    throw new Error(`Workforce Job Summary Work Location row (${where}) does not start with a Position Number; the column layout moved`);
  }
  const jobCode = (job[JOB_INFORMATION.jobCode] ?? "").trim();
  if (jobCode.length > 0 && !JOB_CODE.test(jobCode)) {
    throw new Error(`Workforce Job Summary Job Information row (${where}) does not start with a Job Code; the column layout moved`);
  }
  const businessUnit = (location[WORK_LOCATION.businessUnit] ?? "").trim();
  if (!BUSINESS_UNIT.test(businessUnit)) {
    throw new Error(`Workforce Job Summary Work Location row (${where}) has no Business Unit in its Business Unit column`);
  }
  const endDates = job.slice(JOB_INFORMATION.jobTitle + 1).map((value) => value.trim()).filter((value) => US_DATE.test(value));
  if (endDates.length > 1) {
    throw new Error(`Workforce Job Summary Job Information row (${where}) shows ${String(endDates.length)} dates; only the Expected Job End Date is expected`);
  }
  return UcpathJobRowSchema.parse({
    rowIndex,
    emplRecord: picked.emplRecord,
    hrStatus,
    businessUnit,
    effectiveDate: { state: "present", value: picked.effectiveDate },
    positionNumber: cell(position, "Position Number"),
    deptId: cell(location[WORK_LOCATION.deptId], "Dept ID"),
    department: cell(location[WORK_LOCATION.department], "Department"),
    jobCode: cell(jobCode, "Job Code"),
    jobTitle: cell(job[JOB_INFORMATION.jobTitle], "Job Code Description"),
    expectedJobEndDate: endDates[0] === undefined
      ? { state: "absent", reason: "the Workforce Job Summary Job Information row shows no Expected Job End Date" }
      : { state: "present", value: endDates[0] },
    fte: NOT_READ_FROM_WORKFORCE_JOB_SUMMARY("FTE"),
    emplClass: NOT_READ_FROM_WORKFORCE_JOB_SUMMARY("Empl Class"),
  });
}

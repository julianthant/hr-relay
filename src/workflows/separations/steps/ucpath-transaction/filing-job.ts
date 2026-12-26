import type { UcpathJobSummary } from "../../../../models/ui/ucpath-job-summary.js";
import type { SelectEmploymentOutput } from "../../../../models/workflows/separations/match-active-employment.js";
import { LocalDateSchema } from "../../../../rules/identity/ids.js";

export function filingDate(effectiveDate: string) {
  const [month, day, year] = effectiveDate.split("/");
  return LocalDateSchema.parse(`${year}-${month}-${day}`);
}

export function filingJob(summary: UcpathJobSummary | undefined, emplId: string, employment: SelectEmploymentOutput) {
  if (summary?.emplId !== emplId) return undefined;
  const rows = summary.jobRows.filter(row => row.emplRecord === employment.emplRecord);
  const [row] = rows;
  if (rows.length !== 1 || row === undefined || row.positionNumber.state !== "present" || !/^\d{7,8}$/u.test(row.positionNumber.value)) return undefined;
  if (row.jobCode.state !== "present" || row.jobCode.value !== employment.payrollTitleCode) return undefined;
  if (employment.deptId.state !== "present" || row.deptId.state !== "present" || row.deptId.value !== employment.deptId.value) return undefined;
  if (row.hrStatus.state !== "present" || row.hrStatus.value.trim() === "") return undefined;
  return {
    positionNumber: row.positionNumber.value,
    typedJob: { payrollTitleCode: row.jobCode.value, departmentCode: row.deptId.value, hrStatus: row.hrStatus.value },
  };
}

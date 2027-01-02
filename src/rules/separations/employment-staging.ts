import { z } from "zod";
import { LocalDateSchema } from "../identity/ids.js";
import type { UcpathJobRow, UcpathJobSummary } from "../../models/ui/ucpath-job-summary.js";
import { UcpathJobCellSchema } from "../../models/ui/ucpath-job-summary.js";
import {
  KualiPayrollTitleCodeSchema,
  KualiPayrollTitleSchema,
} from "../../models/ui/kuali-separation-finalization.js";

export const EMPLOYMENT_SELECTION_REFUSAL_CODES = [
  "no-active-employment",
  "concurrent-active-employments",
  "indeterminate-employment-status",
  "payroll-title-code-unreadable",
  "payroll-title-unreadable",
  "requested-title-unreadable",
  "requested-title-conflict",
  "requested-employment-inactive",
  "requested-title-not-found",
] as const;
const EmploymentSelectionRefusalCodeSchema = z.enum(EMPLOYMENT_SELECTION_REFUSAL_CODES);
export type EmploymentSelectionRefusalCode = z.infer<typeof EmploymentSelectionRefusalCodeSchema>;

export const SelectedEmploymentSchema = z.strictObject({
  rowIndex: z.number().int().nonnegative(),
  emplRecord: z.string().min(1),
  positionNumber: z.string().min(1).optional(),
  hrStatus: z.string().min(1),
  businessUnit: z.string().min(1),
  deptId: UcpathJobCellSchema,
  department: UcpathJobCellSchema,
  payrollTitleCode: KualiPayrollTitleCodeSchema,
  payrollTitle: KualiPayrollTitleSchema,
  effectiveDate: UcpathJobCellSchema,
  rowCount: z.number().int().positive(),
});

export const EmploymentSelectionSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("selected"), employment: SelectedEmploymentSchema }),
  z.strictObject({
    state: z.literal("refused"),
    code: EmploymentSelectionRefusalCodeSchema,
    reason: z.string().min(1),
  }),
]);
export type EmploymentSelection = z.infer<typeof EmploymentSelectionSchema>;

export function stageEmployment(active: UcpathJobRow, rowCount: number): EmploymentSelection {
  const payrollTitleCode = KualiPayrollTitleCodeSchema.safeParse(
    active.jobCode.state === "present" ? active.jobCode.value : undefined,
  );
  if (!payrollTitleCode.success) {
    return EmploymentSelectionSchema.parse({
      state: "refused",
      code: "payroll-title-code-unreadable",
      reason: `the active employment (empl record ${active.emplRecord}) carries no usable Job Code `
        + `(${active.jobCode.state === "absent" ? active.jobCode.reason : JSON.stringify(active.jobCode.value)}). `
        + "It is staged into the Kuali document as the Payroll Title Code, and legacy fails loud on a "
        + "blank one too (S24).",
    });
  }
  const payrollTitle = KualiPayrollTitleSchema.safeParse(
    active.jobTitle.state === "present" ? active.jobTitle.value : undefined,
  );
  if (!payrollTitle.success) {
    return EmploymentSelectionSchema.parse({
      state: "refused",
      code: "payroll-title-unreadable",
      reason: `the active employment (empl record ${active.emplRecord}) carries no usable Job Title `
        + `(${active.jobTitle.state === "absent" ? active.jobTitle.reason : JSON.stringify(active.jobTitle.value)}). `
        + "It is staged into the Kuali document as the Payroll Title.",
    });
  }

  return EmploymentSelectionSchema.parse({
    state: "selected",
    employment: {
      rowIndex: active.rowIndex,
      emplRecord: active.emplRecord,
      ...(active.positionNumber.state === "present" ? { positionNumber: active.positionNumber.value } : {}),
      hrStatus: active.hrStatus.state === "present" ? active.hrStatus.value : `Not shown (${active.hrStatus.reason})`,
      businessUnit: active.businessUnit,
      deptId: active.deptId,
      department: active.department,
      payrollTitleCode: payrollTitleCode.data,
      payrollTitle: payrollTitle.data,
      effectiveDate: active.effectiveDate,
      rowCount,
    },
  });
}

export function filingDate(effectiveDate: string) {
  const [month, day, year] = effectiveDate.split("/");
  return LocalDateSchema.parse(`${year}-${month}-${day}`);
}

export function filingJob(summary: UcpathJobSummary | undefined, emplId: string, employment: z.infer<typeof SelectedEmploymentSchema>) {
  if (summary?.emplId !== emplId) return undefined;
  const rows = summary.jobRows.filter(row => row.emplRecord === employment.emplRecord);
  const [row] = rows;
  if (rows.length !== 1 || row === undefined || row.positionNumber.state !== "present" || !/^\d{7,8}$/u.test(row.positionNumber.value)) return undefined;
  if (row.jobCode.state !== "present" || row.jobCode.value !== employment.payrollTitleCode) return undefined;
  if (employment.deptId.state !== "present" || row.deptId.state !== "present" || row.deptId.value !== employment.deptId.value) return undefined;
  const hrStatus = row.hrStatus.state === "present" ? row.hrStatus.value : "Not shown";
  return {
    positionNumber: row.positionNumber.value,
    typedJob: { payrollTitleCode: row.jobCode.value, departmentCode: row.deptId.value, hrStatus },
  };
}

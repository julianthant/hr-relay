import { z } from "zod";
import type { UcpathJobCell, UcpathJobRow } from "../../models/ui/ucpath-job-summary.js";

const JobStatusTierSchema = z.enum(["active", "inactive", "unknown", "not-shown"]);
type JobStatusTier = z.infer<typeof JobStatusTierSchema>;

const JobSummaryDispositionSchema = z.enum([
  "single-active-job",
  "no-active-job",
  "concurrent-active-jobs",
  "indeterminate-status",
  "sole-record",
]);
type JobSummaryDisposition = z.infer<typeof JobSummaryDispositionSchema>;

const ClassifiedJobRowSchema = z.strictObject({
  rowIndex: z.number().int().nonnegative(),
  emplRecord: z.string().min(1),
  hrStatus: z.string().min(1),
  tier: JobStatusTierSchema,
  department: z.string().min(1),
  jobTitle: z.string().min(1),
  effectiveDate: z.string().min(1),
});

export const JobSummaryClassificationSchema = z.strictObject({
  disposition: JobSummaryDispositionSchema,
  rowCount: z.number().int().positive(),
  activeRowCount: z.number().int().nonnegative(),
  inactiveRowCount: z.number().int().nonnegative(),
  unknownRowCount: z.number().int().nonnegative(),
  rows: z.array(ClassifiedJobRowSchema).min(1),
  unreadableCells: z.array(z.string().min(1)),
}).superRefine((classification, context) => {
  const total = classification.activeRowCount
    + classification.inactiveRowCount
    + classification.unknownRowCount;
  if (total !== classification.rowCount) {
    context.addIssue({
      code: "custom",
      path: ["rowCount"],
      message: `tier counts total ${String(total)} but the grid held ${String(classification.rowCount)} rows`,
    });
  }
  if (classification.rows.length !== classification.rowCount) {
    context.addIssue({ code: "custom", path: ["rows"], message: "every grid row must be classified" });
  }
});
export type JobSummaryClassification = z.infer<typeof JobSummaryClassificationSchema>;

export function classifyJobStatus(hrStatus: UcpathJobCell): JobStatusTier {
  if (hrStatus.state === "absent") return "not-shown";
  if (/inactive|terminated|separated/iu.test(hrStatus.value)) return "inactive";
  if (/active/iu.test(hrStatus.value)) return "active";
  return "unknown";
}

function cellText(cell: UcpathJobCell): string {
  return cell.state === "present" ? cell.value : `(unreadable: ${cell.reason})`;
}

function unreadableJobCells(rows: readonly UcpathJobRow[]) {
  const unreadableCells: string[] = [];
  for (const row of rows) {
    for (const [name, cell] of [
      ["Effective Date", row.effectiveDate],
      ["Position Number", row.positionNumber],
      ["Dept ID", row.deptId],
      ["Department", row.department],
      ["Job Code", row.jobCode],
      ["Job Title", row.jobTitle],
      ["Expected Job End Date", row.expectedJobEndDate],
      ["FTE", row.fte],
      ["Empl Class", row.emplClass],
    ] as const) {
      if (cell.state === "absent") {
        unreadableCells.push(`row ${String(row.rowIndex)} (empl record ${row.emplRecord}): ${name}`);
      }
    }
  }
  return unreadableCells;
}

export function classifyJobSummary(
  rows: readonly UcpathJobRow[],
): JobSummaryClassification {
  if (rows.length === 0) {
    throw new Error(
      "job-summary classification received an empty grid; the read refuses to return one, so an "
      + "empty grid here means a caller fabricated it",
    );
  }
  const classified = rows.map((row) => ({
    rowIndex: row.rowIndex,
    emplRecord: row.emplRecord,
    hrStatus: row.hrStatus.state === "present" ? row.hrStatus.value : `(not shown: ${row.hrStatus.reason})`,
    tier: classifyJobStatus(row.hrStatus),
    department: cellText(row.department),
    jobTitle: cellText(row.jobTitle),
    effectiveDate: cellText(row.effectiveDate),
  }));
  const activeRowCount = classified.filter(({ tier }) => tier === "active").length;
  const inactiveRowCount = classified.filter(({ tier }) => tier === "inactive").length;
  const unknownRowCount = classified.filter(({ tier }) => tier === "unknown" || tier === "not-shown").length;
  const disposition: JobSummaryDisposition = classified.length === 1 && classified[0]?.tier === "not-shown"
    ? "sole-record"
    : unknownRowCount > 0
      ? "indeterminate-status"
      : activeRowCount === 0
        ? "no-active-job"
        : activeRowCount === 1
          ? "single-active-job"
          : "concurrent-active-jobs";
  return JobSummaryClassificationSchema.parse({
    disposition,
    rowCount: rows.length,
    activeRowCount,
    inactiveRowCount,
    unknownRowCount,
    rows: classified,
    unreadableCells: unreadableJobCells(rows),
  });
}

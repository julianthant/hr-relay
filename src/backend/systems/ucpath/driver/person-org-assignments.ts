import { z } from "zod";
const AssignmentDetailsSchema = z.strictObject({
  emplRecord: z.string(),
  effectiveDate: z.string(),
  hrStatus: z.string().min(1),
  businessUnit: z.string().regex(/^[A-Z]{4,5}\d?$/),
  positionNumber: z.string(),
  deptId: z.string(),
  department: z.string().min(1),
  jobCode: z.string(),
  jobCodeDescription: z.string().min(1),
  expectedJobEndDate: z.string(),
  fte: z.string(),
  emplClass: z.string(),
});
export type PersonOrgAssignmentDetails = z.infer<typeof AssignmentDetailsSchema>;

export function isAcceptedHdhDepartment(department: string): boolean {
  const normalized = department.toLowerCase();
  return ["housing", "dining", "hospitality"].some((keyword) => normalized.includes(keyword));
}

function isInactiveHrStatus(status: string): boolean {
  return /inactive|terminated|separated/i.test(status);
}

export function deriveAssignmentDetailsFromCells(cells: readonly string[]): PersonOrgAssignmentDetails {
  if (cells.length < 12) {
    throw new Error(`Person Org assignment row has ${String(cells.length)} cells; expected at least 12`);
  }
  const values = cells.map((cell) => cell.trim());
  if (values[6] === "Department Description") {
    throw new Error("Person Org assignment extraction reached a header row instead of data");
  }
  return AssignmentDetailsSchema.parse({
    emplRecord: values[0],
    effectiveDate: values[1],
    hrStatus: values[2],
    businessUnit: values[3],
    positionNumber: values[4],
    deptId: values[5],
    department: values[6],
    jobCode: values[7],
    jobCodeDescription: values[8],
    expectedJobEndDate: values[9],
    fte: values[10],
    emplClass: values[11],
  });
}

export function comparePreferredAssignment(
  left: PersonOrgAssignmentDetails,
  right: PersonOrgAssignmentDetails,
): number {
  const leftActive = !isInactiveHrStatus(left.hrStatus);
  const rightActive = !isInactiveHrStatus(right.hrStatus);
  if (leftActive !== rightActive) return leftActive ? -1 : 1;
  const leftHdh = isAcceptedHdhDepartment(left.department);
  const rightHdh = isAcceptedHdhDepartment(right.department);
  if (leftHdh !== rightHdh) return leftHdh ? -1 : 1;
  const leftRecord = Number.parseInt(left.emplRecord, 10);
  const rightRecord = Number.parseInt(right.emplRecord, 10);
  if (Number.isFinite(leftRecord) && Number.isFinite(rightRecord) && leftRecord !== rightRecord) {
    return rightRecord - leftRecord;
  }
  return 0;
}

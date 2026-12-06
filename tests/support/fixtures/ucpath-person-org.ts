import type { PersonOrgAssignmentDetails } from "../../../src/backend/systems/ucpath/driver/person-org-operation.js";

export function assignmentDetailsToCells(
  details: PersonOrgAssignmentDetails,
): readonly string[] {
  return [
    details.emplRecord, details.effectiveDate, details.hrStatus, details.businessUnit,
    details.positionNumber, details.deptId, details.department, details.jobCode,
    details.jobCodeDescription, details.expectedJobEndDate, details.fte, details.emplClass,
  ];
}

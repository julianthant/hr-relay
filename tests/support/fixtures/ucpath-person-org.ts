import type { PersonOrgAssignmentDetails } from "../../../src/backend/systems/ucpath/driver/person-org-operation.js";

export const compensationPersonOrgAssignments = {
  hdh: { record: 0, title: "Student Assistant", department: "Housing Dining Hospitality" },
  nonHdh: { record: 1, title: "Library Assistant", department: "Library", unit: "UCLA" },
  secondHdh: { record: 1, title: "Dining Assistant", department: "Dining", unit: "UCLA" },
  inactiveHdh: { record: 2, title: "Former Assistant", department: "Housing", status: "Inactive" },
};

export function assignmentDetailsToCells(
  details: PersonOrgAssignmentDetails,
): readonly string[] {
  return [
    details.emplRecord, details.effectiveDate, details.hrStatus, details.businessUnit,
    details.positionNumber, details.deptId, details.department, details.jobCode,
    details.jobCodeDescription, details.expectedJobEndDate, details.fte, details.emplClass,
  ];
}

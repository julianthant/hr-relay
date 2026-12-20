import { CompensationJobSchema } from "../../../../src/models/ui/ucpath-compensation.js";
export const COMP_JOB = CompensationJobSchema.parse({ emplId: "10000001", expectedName: "Lee, Jordan", emplRecord: "0", positionNumber: "40012345", jobCode: "004920" });
export const COMP_HISTORY = [{ effectiveDate: "04/01/2026", sequence: 0, jobCode: "004920", positionNumber: "40012345", hourlyRate: 18, action: "Hire", actionReason: "HIR" }];

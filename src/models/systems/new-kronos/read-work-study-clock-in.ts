import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { UcpathUsDateSchema } from "../../ui/ucpath-smart-hr-termination.js";
import { AssignmentSchema, WorkStudyDateDecision } from "../ucpath/read-work-study-assignment.js";

export const ReadWorkStudyClockIn = defineTaskContract({
  id: taskId("new-kronos/read-work-study-clock-in"), title: "Verify a current-month In punch", effect: "read",
  input: z.strictObject({ assignment: AssignmentSchema, approval: WorkStudyDateDecision.optional() }),
  output: z.strictObject({ rangeStart: UcpathUsDateSchema, rangeEnd: UcpathUsDateSchema, punchDate: UcpathUsDateSchema }),
  errorCodes: ["work-study-date", "work-study-clock-in"],
  subject: { kind: "none", reason: "The timecard visit proves the employee header and the task checks both ID and name." },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" },
  scenarios: ["work-study/planned-transaction"],
  example: { rangeStart: "08/01/2026", rangeEnd: "08/03/2026", punchDate: "08/03/2026" },
});

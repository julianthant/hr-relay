import { PERSON_LOOKUP_EXAMPLE_EID } from "../../workflows/person-lookup/input.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { taskId } from "../../../rules/identity/ids.js";
import { CompensationTimecardInputSchema, CompensationTimecardReadSchema } from "../../ui/new-kronos-compensation.js";

export const NewKronosReadCompensationWorkHistory = defineTaskContract({ id: taskId("new-kronos/read-compensation-work-history"),
  title: "Verify worked hours and current-month clock-in", effect: "read",
  input: CompensationTimecardInputSchema, output: CompensationTimecardReadSchema, errorCodes: ["timecard-unreadable", "subject-mismatch", "BROWSER_SCREENSHOT_CAPTURE_FAILED"],
  subject: { kind: "none", reason: "The complete timecard visit independently proves the employee anchor and displayed name before and after each bounded grid read" },
  freshness: { defaultMaxAgeMs: 0, defaultOverride: "forbidden" }, provenance: { default: "live" }, scenarios: ["comp-update/work-history"],
  example: { emplId: PERSON_LOOKUP_EXAMPLE_EID, expectedName: "Lee, Jordan", rangeStart: "06/11/2026", rangeEnd: "08/03/2026",
    lastDateWorked: "08/03/2026", lastClockInDate: "08/03/2026", complete: true, observedAt: "2026-08-03T18:00:00.000Z" },
});

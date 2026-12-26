import { z } from "zod";
import { taskId } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import { ProcessEidRoster } from "./roster.js";
import { PROCESS_EID_ROW_EXAMPLE } from "../process-eid-row/input.js";
export const ReadProcessEidRoster = defineTaskContract({
  id: taskId("workflow:process-eid/read-roster"), title: "Read captured onboarding roster", effect: "read",
  input: z.strictObject({ roster: ProcessEidRoster }), output: ProcessEidRoster, errorCodes: ["PROCESS_EID_ROSTER_INVALID"],
  subject: { kind: "none", reason: "Reads the run's approved immutable spreadsheet snapshot without resolving a person" },
  freshness: { defaultMaxAgeMs: Number.POSITIVE_INFINITY, defaultOverride: "forbidden" },
  provenance: { default: "live" }, scenarios: ["process-eid/roster"], example: { rows: [PROCESS_EID_ROW_EXAMPLE], skipped: [], hasRows: true },
});

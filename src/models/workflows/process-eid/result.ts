import { WorkflowWorkbookResultSchema } from "../../processing/workbooks/read-result.js";
import { z } from "zod";
import { childRunOutcomeSchema } from "../../workflow/graph.js";
import { ProcessEidRowResult } from "../process-eid-row/match-employee.js";
import { ProcessEidRoster } from "./roster.js";

export const ProcessEidResult = z.strictObject({ roster: ProcessEidRoster, members: z.array(childRunOutcomeSchema(ProcessEidRowResult)), workbook: WorkflowWorkbookResultSchema.optional() });

import { z } from "zod";
import { defineTaskContract } from "../../task/task-contract.js";
import { taskId } from "../../../rules/identity/ids.js";
import { ReadWorkbookReference } from "../../processing/workbooks/read-reference.js";
import { I9_CHECK_BATCH_TASK_POLICY } from "../i9-check/batch.js";

export const ReadI9CheckReferenceConflicts = defineTaskContract({
  ...I9_CHECK_BATCH_TASK_POLICY, id: taskId("workflow:i9-check-start/read-reference-conflicts"), title: "Check for conflicting worksheet rows",
  input: z.strictObject({ reference: ReadWorkbookReference.output.optional() }), output: z.strictObject({ needsChoice: z.boolean() }), example: { needsChoice: false },
});

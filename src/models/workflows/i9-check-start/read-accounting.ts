import { defineTaskContract } from "../../task/task-contract.js";
import { taskId } from "../../../rules/identity/ids.js";
import { ReadI9CheckRows } from "./read-rows.js";
import { I9_CHECK_BATCH_TASK_POLICY, I9_CHECK_ACCOUNTING_EXAMPLE, I9CheckAccountingSchema } from "../i9-check/batch.js";

export const ReadI9CheckAccounting = defineTaskContract({
  ...I9_CHECK_BATCH_TASK_POLICY, id: taskId("workflow:i9-check-start/read-accounting"), title: "Account for reviewed pages and person checks",
  input: ReadI9CheckRows.input, output: I9CheckAccountingSchema, example: I9_CHECK_ACCOUNTING_EXAMPLE,
});

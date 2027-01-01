import { defineWorkflowStore } from "../../workflow-kit/task-registry.js";
import { verifyRowTask } from "./tasks/verify-row.js";
import { matchEmployeeTask } from "./tasks/match-employee.js";
export const processEidRowStore = defineWorkflowStore("process-eid-row", { validateRow: verifyRowTask, resolveEmployee: matchEmployeeTask });

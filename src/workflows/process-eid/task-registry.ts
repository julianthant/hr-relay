import { defineWorkflowStore } from "../../workflow-kit/task-registry.js";
import { readRosterTask } from "./tasks/read-roster.js";
export const processEidStore = defineWorkflowStore("process-eid", { readRoster: readRosterTask });

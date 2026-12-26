import { defineWorkflowStore } from "../../workflow-kit/task-registry.js";
import { readSelectionTask } from "./tasks/read-selection.js";

export const salaryCostTransferStore = defineWorkflowStore("salary-cost-transfer", { readSelection: readSelectionTask });

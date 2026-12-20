import { defineWorkflowStore } from "../../workflow-kit/task-registry.js";
import { readCompensationTransactionPlanTask } from "./tasks/read-transaction-plan.js";
import { readCompensationOutcomeTask } from "./tasks/read-outcome.js";

export const compensationStore = defineWorkflowStore("comp-update", { readTransactionPlan: readCompensationTransactionPlanTask, readOutcome: readCompensationOutcomeTask });

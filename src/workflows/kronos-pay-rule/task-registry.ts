import { defineWorkflowStore } from "../../workflow-kit/task-registry.js";
import { readElectionTask } from "./tasks/read-election.js";
import { readNoChangeTask } from "./tasks/read-no-change.js";

export const kronosPayRuleStore = defineWorkflowStore("kronos-pay-rule", { readElection: readElectionTask, readNoChange: readNoChangeTask });

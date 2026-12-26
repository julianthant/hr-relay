import { newKronosStore } from "../../../../src/backend/systems/new-kronos/task-registry.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { defineBrowserStore } from "../../../../src/workflow-kit/task-registry.js";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { kronosPayRuleWorkflow } from "../../../../src/workflows/kronos-pay-rule/workflow.js";
import { NewKronosSavePayRule } from "../kronos-pay-rule-save.js";
import { executorSteps, executorStores } from "./executor-contracts.js";

const { driver, session, tasks } = newKronosStore;
const savePayRule = defineTask(driver, NewKronosSavePayRule, tasks.savePayRule.impl);
export const payRuleStores = executorStores(defineBrowserStore("new-kronos", driver, session, { ...tasks, savePayRule }));
export const payRuleDescriptor = compileWorkflow({ ...kronosPayRuleWorkflow,
  steps: executorSteps(kronosPayRuleWorkflow.steps, { "save-rule": NewKronosSavePayRule }) }).descriptor;

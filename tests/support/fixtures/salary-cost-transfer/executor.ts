import { ucpathStore } from "../../../../src/backend/systems/ucpath/task-registry.js";
import { CreateSctRedistribution, SaveSctDraft, SaveSctValidation, SubmitSct } from "../../../../src/models/systems/ucpath/save-sct-phase.js";
import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { taskId } from "../../../../src/rules/identity/ids.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { defineBrowserStore } from "../../../../src/workflow-kit/task-registry.js";
import { compileWorkflow } from "../../../../src/workflow-kit/workflow-definition.js";
import { salaryCostTransferWorkflow } from "../../../../src/workflows/salary-cost-transfer/workflow.js";
import { executorSteps, executorStores } from "../integration/executor-contracts.js";

const { __sealed: _draft, ...draft } = SaveSctDraft;
const { __sealed: _run, ...run } = CreateSctRedistribution;
const { __sealed: _validate, ...validate } = SaveSctValidation;
const { __sealed: _submit, ...submit } = SubmitSct;
const launch = { state: "live" } as const;
const commits = {
  draft: defineTaskContract({ ...draft, id: taskId("ucpath/save-synthetic-sct-draft"), launch }),
  redistribute: defineTaskContract({ ...run, id: taskId("ucpath/create-synthetic-sct-run"), launch }),
  validate: defineTaskContract({ ...validate, id: taskId("ucpath/save-synthetic-sct-validation"), launch }),
  submit: defineTaskContract({ ...submit, id: taskId("ucpath/submit-synthetic-sct"), launch }),
};
const { driver, session, tasks } = ucpathStore;
export const transferStores = executorStores(defineBrowserStore("ucpath", driver, session, {
  ...tasks,
  syntheticDraft: defineTask(driver, commits.draft, tasks.draft.impl),
  syntheticRun: defineTask(driver, commits.redistribute, tasks.run.impl),
  syntheticValidate: defineTask(driver, commits.validate, tasks.validate.impl),
  syntheticSubmit: defineTask(driver, commits.submit, tasks.submit.impl),
}));
export const transferExecutorDescriptor = compileWorkflow({ ...salaryCostTransferWorkflow,
  capabilities: { review: false, editData: false }, steps: executorSteps(salaryCostTransferWorkflow.steps, commits) }).descriptor;

import { i9Store } from "../../../src/backend/systems/i9/task-registry.js";
import { childWorkflowModuleOf, workflowModuleOf } from "../../../src/backend/app/registries/workflow-registry.js";
import { I9CreateRemoteRecord } from "../../../src/models/systems/i9/create-remote-record.js";
import { defineBrowserStore } from "../../../src/workflow-kit/task-registry.js";
import { defineTask } from "../../../src/workflow-kit/task.js";
import { compileWorkflow, composeWorkflowModule } from "../../../src/workflow-kit/workflow-definition.js";
import { bindWorkflowDelegationTargets } from "../../../src/workflow-kit/workflow.js";
import { onboardingWorkflow } from "../../../src/workflows/onboarding/workflow.js";
import { I9CreateRemoteRecord as fakeRemote } from "./onboarding-remote.js";

const createRemoteRecord = defineTask(i9Store.driver, fakeRemote, i9Store.tasks.createRemoteRecord.impl);
export const syntheticI9Store = defineBrowserStore("i9", i9Store.driver, i9Store.session, { ...i9Store.tasks, createRemoteRecord });
const compiled = compileWorkflow({ ...onboardingWorkflow, steps: onboardingWorkflow.steps.map(([group, entries]) =>
  [group, entries.map(entry => entry.kind === "transaction" && entry.id === "i9-remote-create"
    ? { ...entry, commitContract: fakeRemote, contracts: entry.contracts.map(contract => contract === I9CreateRemoteRecord ? fakeRemote : contract) }
    : entry)]) });
bindWorkflowDelegationTargets([compiled.descriptor, childWorkflowModuleOf("onboarding", "i9-lookup").descriptor]);
export const syntheticOnboarding = composeWorkflowModule(compiled, workflowModuleOf("onboarding").stores.map(store => store === i9Store ? syntheticI9Store : store));

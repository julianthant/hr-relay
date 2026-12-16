import { composeWorkflowModule, type AnyWorkflowDefinition, type WorkflowModule } from "../../../workflow-kit/workflow-definition.js";
import { taskStoreRegistry } from "./task-registry.js";
import { compileRegisteredWorkflow } from "./workflow-descriptors.js";
import { ASSISTANT_ONLY_WORKFLOWS, CHILD_ONLY_WORKFLOWS, PUBLIC_WORKFLOWS, WORKFLOW_REGISTRATIONS } from "../../../workflows/registry.js";

export function composeRegisteredWorkflow(definition: AnyWorkflowDefinition): WorkflowModule {
  return composeWorkflowModule(compileRegisteredWorkflow(definition), taskStoreRegistry.stores);
}

export const WORKFLOW_MODULES: readonly WorkflowModule[] = Object.freeze([...PUBLIC_WORKFLOWS, ...ASSISTANT_ONLY_WORKFLOWS]
  .map(({ definition }) => composeRegisteredWorkflow(definition)));
export const CHILD_ONLY_WORKFLOW_MODULES: readonly WorkflowModule[] = Object.freeze(CHILD_ONLY_WORKFLOWS.map(({ definition }) => composeRegisteredWorkflow(definition)));

export function workflowQueueCapabilities(workflowId: string): Readonly<{
  sessionItemScope?: boolean;
  groupedBatchLayout?: boolean;
  retryBatchMembers?: boolean;
}> | undefined {
  const registration = WORKFLOW_REGISTRATIONS.find(({ definition }) => String(definition.id) === workflowId);
  return registration !== undefined && "queueCapabilities" in registration ? registration.queueCapabilities : undefined;
}

export const READABLE_WORKFLOW_MODULES = Object.freeze([...WORKFLOW_MODULES, ...CHILD_ONLY_WORKFLOW_MODULES]);
export const DASHBOARD_CATALOG_MODULES = Object.freeze(READABLE_WORKFLOW_MODULES.filter(module => WORKFLOW_MODULES.some(publicModule => publicModule === module)
  || module.descriptor.capabilities?.review === true));

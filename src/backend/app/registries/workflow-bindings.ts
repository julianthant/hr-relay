import type { RuntimeProfile } from "../../../models/config/define-runtime-isolation.js";
import { composeWorkflowModule, type AnyWorkflowDefinition, type WorkflowModule } from "../../../workflow-kit/workflow-definition.js";
import { taskStoreRegistry } from "./task-registry.js";
import { compileRegisteredWorkflow } from "./workflow-descriptors.js";
import { ASSISTANT_ONLY_WORKFLOWS, PUBLIC_WORKFLOWS } from "../../../workflows/registry.js";
import { CHILD_ONLY_WORKFLOWS, WORKFLOW_REGISTRATIONS } from "./workflow-registrations.js";

export { workflowQueueCapabilities } from "./workflow-descriptors.js";

export function composeRegisteredWorkflow(definition: AnyWorkflowDefinition): WorkflowModule {
  return composeWorkflowModule(compileRegisteredWorkflow(definition), taskStoreRegistry.stores);
}

export const WORKFLOW_MODULES: readonly WorkflowModule[] = Object.freeze([...PUBLIC_WORKFLOWS, ...ASSISTANT_ONLY_WORKFLOWS]
  .map(({ definition }) => composeRegisteredWorkflow(definition)));
export const CHILD_ONLY_WORKFLOW_MODULES: readonly WorkflowModule[] = Object.freeze(CHILD_ONLY_WORKFLOWS.map(({ definition }) => composeRegisteredWorkflow(definition)));

export const READABLE_WORKFLOW_MODULES = Object.freeze([...WORKFLOW_MODULES, ...CHILD_ONLY_WORKFLOW_MODULES]);
export const DASHBOARD_CATALOG_MODULES = Object.freeze(READABLE_WORKFLOW_MODULES.filter(module => WORKFLOW_MODULES.some(publicModule => publicModule === module)
  || module.descriptor.capabilities?.review === true));

const developmentListings = Object.freeze(WORKFLOW_REGISTRATIONS.flatMap(registration =>
  "developmentListing" in registration ? [Object.freeze({ id: registration.definition.id, scope: registration.developmentListing })] : []));

export function listsWorkflow(id: string, profile: RuntimeProfile, surface: "dashboard" | "explorer") {
  return profile === "development" || !developmentListings.some(entry => entry.scope === "family"
    ? id === entry.id || id.startsWith(`${entry.id}-`)
    : surface === "dashboard" && id === entry.id);
}

export function listedWorkflowModules(modules: readonly WorkflowModule[], profile: RuntimeProfile) {
  return profile === "development" ? modules : Object.freeze(modules.filter(({ descriptor }) => listsWorkflow(descriptor.id, profile, "explorer")));
}

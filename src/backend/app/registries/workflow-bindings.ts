import { FingerprintSchema } from "../../../rules/identity/ids.js";
import { compileWorkflow, composeWorkflowModule, type AnyWorkflowDefinition, type PrecomputedWorkflowIdentity, type WorkflowModule } from "../../../workflow-kit/workflow-definition.js";
import { taskStoreRegistry } from "./task-registry.js";
import { ASSISTANT_ONLY_WORKFLOWS, CHILD_ONLY_WORKFLOWS, PUBLIC_WORKFLOWS, WORKFLOW_REGISTRATIONS } from "../../../workflows/registry.js";

declare const RELAY_WORKFLOW_FINGERPRINTS: Readonly<Record<string, string>> | undefined;
const BUILT_FINGERPRINTS = typeof RELAY_WORKFLOW_FINGERPRINTS === "undefined" ? undefined : RELAY_WORKFLOW_FINGERPRINTS;

function builtIdentity(definition: AnyWorkflowDefinition): PrecomputedWorkflowIdentity | undefined {
  if (BUILT_FINGERPRINTS === undefined) return undefined;
  const id = String(definition.id);
  if (!Object.hasOwn(BUILT_FINGERPRINTS, id)) throw new Error(`relay-workflow-fingerprint-unbuilt: ${id}`);
  return { contractFingerprint: FingerprintSchema.parse(BUILT_FINGERPRINTS[id]) };
}

export function composeRegisteredWorkflow(definition: AnyWorkflowDefinition): WorkflowModule {
  return composeWorkflowModule(compileWorkflow(definition, builtIdentity(definition)), taskStoreRegistry.stores);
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

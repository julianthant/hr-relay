import type { AnyWorkflowDefinition, WorkflowModule } from "../../../workflow-kit/workflow-definition.js";
import { assertRowSelection } from "../../../workflow-kit/validation/row-selection.js";
import { bindWorkflowDelegationTargets, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { WORKFLOW_REGISTRATIONS } from "../../../workflows/registry.js";
import { CHILD_ONLY_WORKFLOW_MODULES, composeRegisteredWorkflow, WORKFLOW_MODULES } from "./workflow-registry.js";

export const STEP_PROOF_MODULES: readonly WorkflowModule[] = Object.freeze(WORKFLOW_REGISTRATIONS
  .flatMap(({ proofs }): readonly { readonly definition: AnyWorkflowDefinition; readonly order: number }[] => proofs)
  .toSorted((left, right) => left.order - right.order)
  .map(({ definition }) => composeRegisteredWorkflow(definition)));
for (const { descriptor } of STEP_PROOF_MODULES) assertRowSelection(descriptor);
const descriptors = [...WORKFLOW_MODULES, ...CHILD_ONLY_WORKFLOW_MODULES, ...STEP_PROOF_MODULES].map(({ descriptor }) => descriptor);
bindWorkflowDelegationTargets(descriptors);
const registeredIds = descriptors.map(({ id }) => String(id));
if (new Set(registeredIds).size !== registeredIds.length) {
  throw new Error("step proof ids repeat or equal a registered workflow id");
}

export const STEP_PROOF_DESCRIPTORS: readonly AnyWorkflowDescriptor[] = Object.freeze(
  STEP_PROOF_MODULES.map((module) => module.descriptor),
);

export function stepProofModuleOf(id: string) {
  return STEP_PROOF_MODULES.find(
    (module) => String(module.descriptor.id) === id,
  );
}

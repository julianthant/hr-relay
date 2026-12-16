import { FingerprintSchema } from "../../../rules/identity/ids.js";
import { compileWorkflow, type AnyWorkflowDefinition, type PrecomputedWorkflowIdentity } from "../../../workflow-kit/workflow-definition.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { ASSISTANT_ONLY_WORKFLOWS, CHILD_ONLY_WORKFLOWS, createWorkflowDescriptorRegistry, PUBLIC_WORKFLOWS } from "../../../workflows/registry.js";

declare const RELAY_WORKFLOW_FINGERPRINTS: Readonly<Record<string, string>> | undefined;
const BUILT_FINGERPRINTS = typeof RELAY_WORKFLOW_FINGERPRINTS === "undefined" ? undefined : RELAY_WORKFLOW_FINGERPRINTS;

function builtIdentity(definition: AnyWorkflowDefinition): PrecomputedWorkflowIdentity | undefined {
  if (BUILT_FINGERPRINTS === undefined) return undefined;
  const id = String(definition.id);
  if (!Object.hasOwn(BUILT_FINGERPRINTS, id)) throw new Error(`relay-workflow-fingerprint-unbuilt: ${id}`);
  return { contractFingerprint: FingerprintSchema.parse(BUILT_FINGERPRINTS[id]) };
}

export function compileRegisteredWorkflow(definition: AnyWorkflowDefinition) {
  return compileWorkflow(definition, builtIdentity(definition));
}

const descriptorsOf = (registrations: readonly Readonly<{ definition: AnyWorkflowDefinition }>[]) =>
  registrations.map(({ definition }) => compileRegisteredWorkflow(definition).descriptor);
globalThis.relayLaneMark?.("compile-start");
const standalone = descriptorsOf([...PUBLIC_WORKFLOWS, ...ASSISTANT_ONLY_WORKFLOWS]);
const children = descriptorsOf(CHILD_ONLY_WORKFLOWS);
createWorkflowDescriptorRegistry(standalone, children);
const readable = new Map<string, AnyWorkflowDescriptor>([...standalone, ...children].map(descriptor => [String(descriptor.id), descriptor]));
globalThis.relayLaneMark?.("compiled");

export function readableWorkflowDescriptor(workflowId: string): AnyWorkflowDescriptor | undefined {
  return readable.get(workflowId);
}

import { FingerprintSchema, WorkflowIdSchema, type Fingerprint } from "../../../rules/identity/ids.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { compileWorkflow, type AnyWorkflowDefinition, type PrecomputedWorkflowIdentity } from "../../../workflow-kit/workflow-definition.js";
import type { WorkflowRecords, WorkflowRecordsDeclaration } from "../../../workflow-kit/records-declaration.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { ASSISTANT_ONLY_WORKFLOWS, createWorkflowDescriptorRegistry, PUBLIC_WORKFLOWS } from "../../../workflows/registry.js";
import { CHILD_ONLY_WORKFLOWS, WORKFLOW_REGISTRATIONS } from "./workflow-registrations.js";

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
const standalone = descriptorsOf([...PUBLIC_WORKFLOWS, ...ASSISTANT_ONLY_WORKFLOWS]);
const children = descriptorsOf(CHILD_ONLY_WORKFLOWS);
const registry = createWorkflowDescriptorRegistry(standalone, children);
export const PUBLIC_WORKFLOW_DESCRIPTORS = registry.descriptors;
export const publicWorkflowDescriptor = registry.resolve;
const readable = new Map<string, AnyWorkflowDescriptor>([...standalone, ...children].map(descriptor => [String(descriptor.id), descriptor]));
export const READABLE_WORKFLOW_IDS = Object.freeze([...readable.values()].map(({ id }) => id));

export function readableWorkflowDescriptor(workflowId: string): AnyWorkflowDescriptor | undefined {
  return readable.get(workflowId);
}

export function stepProofDescriptorOf(id: string): AnyWorkflowDescriptor | undefined {
  const proof = WORKFLOW_REGISTRATIONS.flatMap(({ proofs }): readonly { readonly definition: AnyWorkflowDefinition }[] => proofs)
    .find(({ definition }) => String(definition.id) === id);
  return proof === undefined ? undefined : compileRegisteredWorkflow(proof.definition).descriptor;
}

export function workflowQueueCapabilities(workflowId: string): Readonly<{
  standaloneReadingRecovery?: boolean;
  sessionItemScope?: boolean;
  groupedBatchLayout?: boolean;
  retryBatchMembers?: boolean;
  failedStartPeople?: (value: unknown) => readonly string[];
}> | undefined {
  const registration = WORKFLOW_REGISTRATIONS.find(({ definition }) => String(definition.id) === workflowId);
  return registration !== undefined && "queueCapabilities" in registration ? registration.queueCapabilities : undefined;
}

type RecordsRegistration = Readonly<{ definition: Pick<AnyWorkflowDefinition, "id">; records?: WorkflowRecordsDeclaration }>;

export function createWorkflowRecords(registrations: readonly (RecordsRegistration & Readonly<{ proofs?: readonly RecordsRegistration[] }>)[],
  standalone: readonly Pick<RecordsRegistration, "definition">[] = []): WorkflowRecords {
  const declared = registrations.flatMap((registration): RecordsRegistration[] => [registration, ...registration.proofs ?? []])
    .flatMap(({ definition, records }) => records === undefined ? [] : [{ id: String(definition.id), records }]);
  const declarations = new Map(declared.map(({ id, records }) => [id, records]));
  return Object.freeze({
    of: (workflowId: string): WorkflowRecordsDeclaration | undefined => declarations.get(workflowId),
    resolve: readableWorkflowDescriptor,
    edges: Object.freeze(declared.flatMap(({ id, records }) => (records.members ?? [])
      .map(({ workflow, edge, group = id }) => Object.freeze({ owner: id, member: workflow, edge, group })))),
    uploads: Object.freeze(declared.flatMap(({ records }) => records.upload ?? [])),
    workbooks: Object.freeze(standalone.map(({ definition }) => WorkflowIdSchema.parse(definition.id))),
  });
}

export const WORKFLOW_RECORDS = createWorkflowRecords(WORKFLOW_REGISTRATIONS, [...PUBLIC_WORKFLOWS, ...ASSISTANT_ONLY_WORKFLOWS]);

export function descriptorSetHash(fingerprints: readonly string[]): Fingerprint {
  return FingerprintSchema.parse(
    sha256Hex(`hrauto:descriptor-set:v1\0${[...fingerprints].sort().join("\n")}`),
  );
}

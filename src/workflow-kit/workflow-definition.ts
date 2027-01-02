import { WorkflowStepReviewSchema } from "../models/workflow/review-spec.js";
import { deepFreeze } from "../rules/validation/immutability.js";
import type { Fingerprint } from "../rules/identity/ids.js";
import { z } from "zod";
import type { IntakeProjection } from "../models/intake/projection.js";
import type { AnyCommitTaskContract, AnyPrepareTaskContract, AnyReadTaskContract } from "../models/task/task-contract.js";
import type { CompletionProgram } from "../models/workflow/completion.js";
import type { RuntimeFlowNode } from "../models/workflow/graph.js";
import { WorkflowIdSchema } from "../rules/identity/ids.js";
import type { AnyNodeEntry } from "./flow.js";
import type { RegisteredTaskStore } from "./task-registry.js";
import type { WorkflowModuleRole } from "./validation/module-role.js";
import { WorkflowModuleRoleSchema } from "./validation/module-role.js";
import type { AnyWorkflowDescriptor, WorkflowDescriptor, WorkflowDescriptorSpec } from "./workflow.js";
import { defineWorkflowDescriptor, parseWorkbookRequirement } from "./workflow.js";
import { assertCompiledWorkflowReview } from "./workflow-review-validation.js";
import type { defineReferenceCheck } from "./reference-check.js";
import {
  GROUP_OWNER, type WorkflowEntryKind, type WorkflowTimelineGroup, type TaskEntryIdentity,
  type WorkflowTimelineTuple, type WorkflowResultDeclaration, type WorkflowAuthor,
} from "./workflow-entries.js";
import { flattenEntries, validateSteps, entryNodeIds } from "./workflow-entry-graph.js";
import { workflowAuthor } from "./workflow-entry-author.js";
import { REFERENCE_CHECK_STEP, referenceStages } from "./workflow-reference-stages.js";
import { definitionFingerprint, compileFlow, referenceBindings, compileTimeline, executionEntries } from "./workflow-graph-compiler.js";

export { defineStepEntries } from "./workflow-entry-author.js";
export { flattenEntries } from "./workflow-entry-graph.js";
export { REFERENCE_CHECK_STEP, projectRunTimeline, referenceStageSource } from "./workflow-reference-stages.js";
export type {
  WorkflowEntryKind, WorkflowTimelineGroup, WorkflowGroupOptions, WorkflowEntry, AnyWorkflowEntry,
  WorkflowEntryScope, TaskEntryIdentity, BranchEntryIdentity, GateEntryIdentity, TransactionEntryIdentity,
  ParallelEntryIdentity, ParallelBranchDeclaration, ParallelEntryOutput, DelegateEntryIdentity,
  DelegateEntryOutput, WorkflowTimelineTuple, WorkflowResultDeclaration, WorkflowAuthor,
} from "./workflow-entries.js";

const RequiredDelegationSchema = z.strictObject({
  edgeIds: z.array(z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)).min(1).readonly(),
  reason: z.string().trim().min(1),
});

type CompiledState = Readonly<Record<string, AnyNodeEntry>>;
export type WorkflowDefinitionPresentation<
  InputSchema extends z.ZodType,
  ResultSchema extends z.ZodType,
  Completion extends CompletionProgram | undefined,
> = Omit<
  WorkflowDescriptorSpec<
    InputSchema,
    ResultSchema,
    readonly RuntimeFlowNode[],
    Completion,
    CompiledState,
    readonly string[]
  >,
  "flow" | "timeline" | "contractFingerprint"
> & {
  readonly requiredDelegation?: Readonly<z.infer<typeof RequiredDelegationSchema>>;
  readonly modeSkipsTransaction?: Readonly<{ mode: string; nodeId: string; commit: AnyCommitTaskContract }>;
};

export interface WorkflowDefinitionSpec<
  InputSchema extends z.ZodType,
  ResultSchema extends z.ZodType,
  Completion extends CompletionProgram | undefined = undefined,
> extends WorkflowDefinitionPresentation<InputSchema, ResultSchema, Completion> {
  readonly input: InputSchema;
  readonly role: WorkflowModuleRole;
  readonly intake?: IntakeProjection;
  readonly referenceCheck?: ReturnType<typeof defineReferenceCheck>;
  readonly steps: (author: WorkflowAuthor<InputSchema>) => Readonly<{
    steps: readonly WorkflowTimelineTuple[];
    result: WorkflowResultDeclaration<InputSchema, ResultSchema>;
  }>;
}

export interface WorkflowDefinition<
  InputSchema extends z.ZodType = z.ZodType,
  ResultSchema extends z.ZodType = z.ZodType,
  Completion extends CompletionProgram | undefined = CompletionProgram | undefined,
> extends WorkflowDefinitionPresentation<InputSchema, ResultSchema, Completion> {
  readonly kind: "workflow-definition";
  readonly requiredWorkbookFields: readonly string[];
  readonly workbookReference?: WorkflowDefinitionPresentation<InputSchema, ResultSchema, Completion>["workbookReference"];
  readonly workbookCheck?: WorkflowDefinitionPresentation<InputSchema, ResultSchema, Completion>["workbookCheck"];
  readonly referenceCheck?: ReturnType<typeof defineReferenceCheck>;
  readonly input: InputSchema;
  readonly role: WorkflowModuleRole;
  readonly intake?: IntakeProjection;
  readonly steps: readonly WorkflowTimelineTuple[];
  readonly result: WorkflowResultDeclaration<InputSchema, ResultSchema>;
}

export type AnyWorkflowDefinition = WorkflowDefinition<z.ZodType, z.ZodType, CompletionProgram | undefined>;

export type StepProofSpec<Input extends z.ZodType, Result extends z.ZodType> = Omit<WorkflowDefinitionSpec<Input, Result>, "id" | "role">;

export function reuseTask<const Identity extends TaskEntryIdentity, Input>(
  step: WorkflowTimelineGroup,
  identity: Identity,
  bind: (input: Input) => z.input<Identity["contract"]["input"]>,
) {
  return Object.freeze({
    identity: Object.freeze({ ...identity, step }),
    bind: ({ input }: Readonly<{ input: Input }>) => bind(input),
  });
}

export function defineStep<const Spec extends {
  readonly group: WorkflowTimelineGroup;
  readonly proof: { readonly id: string; readonly order: number };
}>(spec: Spec): Readonly<Spec> {
  return Object.freeze(spec);
}

export function inheritStepProof<Input extends z.ZodType>(parent: WorkflowDefinition<Input>) {
  return {
    requiredWorkbookFields: parent.requiredWorkbookFields,
    ...(parent.workbookReference === undefined ? {} : { workbookReference: parent.workbookReference }),
    ...(parent.workbookCheck === undefined ? {} : { workbookCheck: parent.workbookCheck }),
    ...(parent.referenceKeys === undefined ? {} : { referenceKeys: parent.referenceKeys }),
    version: 1,
    icon: parent.icon,
    category: parent.category,
    input: parent.input,
    canonicalInput: parent.canonicalInput,
    inputSubject: parent.inputSubject,
    surface: { shape: "single" as const },
    enqueue: parent.enqueue,
    actions: parent.actions,
    surfaces: parent.surfaces,
    verdicts: [],
    details: [],
    identity: parent.identity,
    presentation: parent.presentation,
    scenarios: parent.scenarios,
  };
}

export function defineStepProof<
  Parent extends AnyWorkflowDefinition,
  Input extends z.ZodType,
  Result extends z.ZodType,
>(parent: Parent, step: Readonly<{
  group: WorkflowTimelineGroup;
  proof: Readonly<{
    id: string;
    order: number;
    build: (parent: Parent) => StepProofSpec<Input, Result>;
  }>;
}>) {
  const spec = step.proof.build(parent);
  const authored = spec.steps(workflowAuthor<Input>());
  const nodeIds = new Set(flattenEntries(authored.steps).flatMap(entryNodeIds));
  const definition = defineWorkflow({
    ...spec,
    id: step.proof.id,
    role: { kind: "chunk-harness", of: WorkflowIdSchema.parse(parent.id), step: step.group.key },
    nodePurposes: spec.nodePurposes ?? parent.nodePurposes?.filter(({ nodeId }) => nodeIds.has(nodeId)),
    steps: () => authored,
  });
  return Object.freeze({ definition, order: step.proof.order });
}

function freezeSteps(steps: readonly WorkflowTimelineTuple[]) {
  return Object.freeze(steps.map(([group, entries]) => Object.freeze([
    Object.freeze(Object.defineProperty({ ...group,
      ...(group.review === undefined ? {} : { review: deepFreeze(WorkflowStepReviewSchema.parse(group.review)) }),
    }, GROUP_OWNER, {
      value: group[GROUP_OWNER] ?? group, enumerable: false,
    })),
    Object.freeze([...entries]),
  ] as const)));
}

function referenceRows(rows: WorkflowDefinition["rows"], referenceCheck: WorkflowDefinition["referenceCheck"]) {
  return referenceCheck !== undefined && rows !== undefined
    && !rows.some(row => row.members.some(member => member.workflow === undefined && member.step === REFERENCE_CHECK_STEP.key))
    ? [{ ...REFERENCE_CHECK_STEP, members: [{ step: REFERENCE_CHECK_STEP.key }] }, ...rows] : rows;
}

function referenceNodePurposes(purposes: WorkflowDefinition["nodePurposes"], reference: WorkflowTimelineTuple | undefined) {
  if (purposes === undefined || reference === undefined) return {};
  return { nodePurposes: Object.freeze([...purposes, ...reference[1].map(node => ({
    nodeId: node.id, purpose: node.kind === "gate"
      ? "Review the differences between the resolved values and the captured worksheets."
      : "Compare newly resolved values against the selected worksheets.",
  }))]) };
}

export function defineWorkflow<
  InputSchema extends z.ZodType,
  ResultSchema extends z.ZodType,
  Completion extends CompletionProgram | undefined = undefined,
>(
  spec: WorkflowDefinitionSpec<InputSchema, ResultSchema, Completion>,
): WorkflowDefinition<InputSchema, ResultSchema, Completion> {
  const id = WorkflowIdSchema.parse(spec.id);
  WorkflowModuleRoleSchema.parse(spec.role);
  const { requiredWorkbookFields, workbookReference, workbookCheck } = parseWorkbookRequirement(
    spec.requiredWorkbookFields, spec.workbookReference, spec.referenceCheck?.selection ?? spec.workbookCheck);
  const { steps: authorSteps, input, role, intake, ...presentation } = spec;
  const author = workflowAuthor<InputSchema>(spec.capabilities?.delegationDisplay);
  const authored = authorSteps(author);
  const reference = spec.referenceCheck === undefined || authored.steps.some(([group]) => group.key === REFERENCE_CHECK_STEP.key)
    ? undefined : referenceStages(spec.referenceCheck, authored.steps, author);
  const steps = reference === undefined ? authored.steps : [reference, ...authored.steps];
  const rows = referenceRows(spec.rows, spec.referenceCheck);
  const result = reference === undefined || authored.result.references.length > 0 ? authored.result : {
    ...authored.result, references: reference[1].slice(-2),
  };
  validateSteps(id, steps, result.references);

  for (const entry of flattenEntries(steps)) Object.freeze(entry.references);
  Object.freeze(result.references);
  return Object.freeze({
    ...presentation,
    presentation: deepFreeze(spec.presentation),
    ...(spec.requiredDelegation === undefined ? {} : { requiredDelegation: Object.freeze(RequiredDelegationSchema.parse(spec.requiredDelegation)) }),
    ...referenceNodePurposes(spec.nodePurposes, reference),
    ...(rows === undefined ? {} : { rows }),
    requiredWorkbookFields,
    ...(workbookReference === undefined ? {} : { workbookReference }),
    ...(workbookCheck === undefined ? {} : { workbookCheck }),
    kind: "workflow-definition",
    input,
    role,
    ...(intake === undefined ? {} : { intake }),
    steps: freezeSteps(steps),
    result: Object.freeze(result),
  });
}

export type CompiledWorkflowDescriptor<
  InputSchema extends z.ZodType,
  ResultSchema extends z.ZodType,
  Completion extends CompletionProgram | undefined,
> = WorkflowDescriptor<
  InputSchema,
  ResultSchema,
  readonly RuntimeFlowNode[],
  Completion,
  CompiledState,
  readonly string[]
>;

export interface CompiledWorkflow<
  InputSchema extends z.ZodType = z.ZodType,
  ResultSchema extends z.ZodType = z.ZodType,
  Completion extends CompletionProgram | undefined = CompletionProgram | undefined,
> {
  readonly kind: "compiled-workflow";
  readonly definition: WorkflowDefinition<InputSchema, ResultSchema, Completion>;
  readonly descriptor: CompiledWorkflowDescriptor<InputSchema, ResultSchema, Completion>;
  readonly contracts: readonly (AnyReadTaskContract | AnyPrepareTaskContract | AnyCommitTaskContract)[];
  readonly storeNamespaces: readonly string[];
}

export type AnyCompiledWorkflow = CompiledWorkflow<z.ZodType, z.ZodType, CompletionProgram | undefined>;

const COMPILED = new WeakMap<object, AnyCompiledWorkflow>();
const DESCRIPTOR_DEFINITIONS = new WeakMap<object, AnyWorkflowDefinition>();

function storeNamespace(contract: AnyReadTaskContract | AnyPrepareTaskContract | AnyCommitTaskContract): string {
  return String(contract.id).slice(0, String(contract.id).lastIndexOf("/"));
}

export type PrecomputedWorkflowIdentity = Readonly<{ contractFingerprint: Fingerprint }>;

export function compileWorkflow<
  InputSchema extends z.ZodType,
  ResultSchema extends z.ZodType,
  Completion extends CompletionProgram | undefined,
>(
  definition: WorkflowDefinition<InputSchema, ResultSchema, Completion>,
  precomputed?: PrecomputedWorkflowIdentity,
): CompiledWorkflow<InputSchema, ResultSchema, Completion> {
  const existing = COMPILED.get(definition);
  if (existing !== undefined) return existing as CompiledWorkflow<InputSchema, ResultSchema, Completion>;
  if (definition.kind !== "workflow-definition") {
    throw new Error("compileWorkflow requires a value produced by defineWorkflow");
  }
  const { kind, input, role, intake, steps, result, referenceCheck, modeSkipsTransaction, requiredDelegation, ...presentation } = definition;
  void modeSkipsTransaction;
  void requiredDelegation;
  void kind;
  void input;
  void role;
  void intake;
  void result;
  const order = executionEntries(definition);
  const dependencies = referenceBindings(order, referenceCheck);
  const { timeline, usesDefaultTimeline } = compileTimeline(steps, referenceCheck);
  const contracts = Object.freeze(flattenEntries(steps).flatMap(({ contracts: owned }) => owned));
  const descriptor = defineWorkflowDescriptor({
    ...presentation,
    contractFingerprint: precomputed === undefined ? definitionFingerprint(definition, order, dependencies, contracts) : precomputed.contractFingerprint,
    flow: compileFlow(definition, order, dependencies),
    ...(usesDefaultTimeline ? {} : { timeline }),
  });
  assertCompiledWorkflowReview(descriptor, definition);
  const compiled: CompiledWorkflow<InputSchema, ResultSchema, Completion> = Object.freeze({
    kind: "compiled-workflow",
    definition,
    descriptor,
    contracts,
    storeNamespaces: Object.freeze([...new Set(contracts.map(storeNamespace))]),
  });
  COMPILED.set(definition, compiled);
  DESCRIPTOR_DEFINITIONS.set(descriptor, definition);
  return compiled;
}

export interface WorkflowModule<
  Descriptor extends AnyWorkflowDescriptor = AnyWorkflowDescriptor,
> {
  readonly descriptor: Descriptor;
  readonly stores: readonly RegisteredTaskStore[];
  readonly role: WorkflowModuleRole;
  readonly intake?: IntakeProjection;
  readonly definition: AnyWorkflowDefinition;
}

export function composeWorkflowModule<
  InputSchema extends z.ZodType,
  ResultSchema extends z.ZodType,
  Completion extends CompletionProgram | undefined,
>(
  compiled: CompiledWorkflow<InputSchema, ResultSchema, Completion>,
  availableStores: readonly RegisteredTaskStore[],
): WorkflowModule<CompiledWorkflowDescriptor<InputSchema, ResultSchema, Completion>> {
  const workflowId = String(compiled.descriptor.id);
  if (COMPILED.get(compiled.definition) !== compiled) {
    throw new Error(`workflow ${workflowId} module does not use the compiled workflow of its own definition`);
  }
  const stores = compiled.storeNamespaces.map((namespace) => {
    const matchingStores = availableStores.filter((candidate) => String(candidate.namespace) === namespace);
    if (matchingStores.length === 0) {
      throw new Error(`workflow ${workflowId} requires missing store ${namespace}`);
    }
    if (matchingStores.length > 1) {
      throw new Error(`workflow ${workflowId} found duplicate stores for ${namespace}`);
    }
    const [store] = matchingStores;
    if (store === undefined) throw new Error(`workflow ${workflowId} lost store ${namespace}`);
    for (const contract of compiled.contracts.filter((candidate) => storeNamespace(candidate) === namespace)) {
      if (!Object.values(store.tasks).some((task) => task.contract === contract)) {
        throw new Error(`workflow ${workflowId} cannot resolve exact contract ${contract.id}`);
      }
    }
    return store;
  }).sort((left, right) => {
    if (left.kind === right.kind) return 0;
    return left.kind === "browser" ? -1 : 1;
  });
  const { definition } = compiled;
  return Object.freeze({
    descriptor: compiled.descriptor,
    stores: Object.freeze(stores),
    role: definition.role,
    ...(definition.intake === undefined ? {} : { intake: definition.intake }),
    definition,
  });
}

export function workflowDefinitionOf(descriptor: object): AnyWorkflowDefinition | undefined {
  return DESCRIPTOR_DEFINITIONS.get(descriptor);
}

export function workflowEntryKinds(definition: AnyWorkflowDefinition): readonly WorkflowEntryKind[] {
  return Object.freeze([...new Set(flattenEntries(definition.steps).map(({ kind }) => kind))]);
}

export function workflowExplorerDeclaration(definition: AnyWorkflowDefinition) {
  const compiled = COMPILED.get(definition);
  if (compiled === undefined) throw new Error(`workflow ${definition.id} has no compiled definition`);
  return Object.freeze(definition.steps.map(([group, entries]) => Object.freeze({
    key: group.key,
    label: group.label,
    ...(group.description === undefined ? {} : { description: group.description }),
    ...(group.system === undefined ? {} : { system: group.system }),
    ...(group.operatorFields === undefined ? {} : { operatorFields: group.operatorFields }),
    entries: Object.freeze(entries.map((entry) => Object.freeze({
      id: entry.id,
      kind: entry.kind,
      nodeIds: Object.freeze([...entryNodeIds(entry)]),
      dependsOn: Object.freeze(entry.references.map((reference) => reference.id)),
      taskIds: Object.freeze(entry.contracts.map((contract) => String(contract.id))),
    }))),
  })));
}

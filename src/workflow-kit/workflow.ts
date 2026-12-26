import type { WorkbookReferenceLookup, RunWorkbookReference } from "../models/dashboard/workbooks.js";
import type { PlannedRunOutput } from "../models/dashboard/run-outputs.js";
import type { WorkflowWorkbookRequirement } from "../models/dashboard/workbook-library.js";
import type { RerunValueMappingSpec } from "../models/workflow/rerun-values.js";
import type { ProtectedInputDeclaration } from "../models/write-safety/protected-input.js";
import type { z } from "zod";
import type { FailureCorrection } from "../models/workflow/failure-correction.js";
import type { AnyTaskContract } from "../models/task/task-contract.js";
import type { BrowserSystemIdSchema } from "../rules/identity/ids.js";
import type { Fingerprint, NodeId, ScenarioId, WorkflowId } from "../rules/identity/ids.js";
import type { RunPreviewStep } from "../models/run/result.js";
import type { ErrorCatalogCode } from "../models/failures/error-catalog.js";
import type { OcrApprovedSnapshot } from "../models/ocr/review.js";
import type { StartRowDeclaration, StepLockReason, StepOmissionSpec, StepOmissions } from "../models/workflow/step-omission.js";
import type { CanonicalInputSchema } from "../models/workflow/canonical-input.js";
import type { CompletionConsumptionSpec, CompletionProgram, CoordinatorPolicy, SealedCompletionProgram } from "../models/workflow/completion.js";
import type { GraphNodeBase, RuntimeFlowNode } from "../models/workflow/graph.js";
import type { WorkflowSurfaces } from "../models/workflow/ingress.js";
import type {
  DetailProjectionSpecRuntimeSchema, DetailCondition, OutcomeProjection, ResultTitleProjection, ResultSubtitleProjection, WorkflowOperatorField,
  ArtifactSinkId, EnqueuePolicy,
  GateProjectionDefinition,
  IconName,
  InputSubject,
  NodePurposeSpec,
  StepProjection,
  SurfaceShape,
  TimelineCategoryProjection,
  VerdictDefinition,
  WorkflowActionPolicy,
  WorkflowCategory,
  WorkflowCapabilities,
} from "../models/workflow/presentation.js";
import { deriveGraphCoveragePoints, type GraphCoveragePoint } from "./validation/scenario-coverage.js";
import type { AnyNodeEntry, OutputsOf, WorkflowResultSpec } from "./flow.js";
import { createTerminalResultAuthority, type WorkflowTerminalResultExecution } from "./workflow-terminal.js";
import { createWorkflowDelegation } from "./workflow-delegation.js";
import type { WorkflowDescriptorSpec } from "./workflow-authoring.js";
import { compileDescriptor, createPlanning } from "./workflow-compiler.js";
import { createResultExecution } from "./workflow-results.js";

export * from "./workflow-authoring.js";
export { runtimeNodeLabel } from "./workflow-projections.js";
export type { WorkflowTerminalResultExecution } from "./workflow-terminal.js";
export type { DelegationAccountingPlan } from "./workflow-delegation.js";

export interface DetailProjectionSpec<S> {
  readonly key: string;
  readonly label: string;
  readonly source: Readonly<{ nodeId: keyof S & string; fieldPath: string }>
    | Readonly<{ kind: "result"; fieldPath: string }> | Readonly<{ kind: "input-title" }>;
  readonly when?: DetailCondition;
  readonly queue?: Readonly<{
    order: 1 | 2 | 3;
    from?: readonly Readonly<{ nodeId: keyof S & string; fieldPath: string; only?: string; provenWhen?: Readonly<{ fieldPath: string; equals: string }> }>[];
    words?: Readonly<Record<string, string>>;
    groupable?: true;
  }>;
  readonly display: "text" | "eid" | "date" | "count" | "badge" | "person-name";
}

export interface SubjectProjectionSpec<S> {
  readonly nodeId: keyof S & string;
  readonly fieldPath: string;
  readonly eidFieldPath?: string;
}

export interface WorkflowCapabilitiesSpec {
  readonly review: boolean;
  readonly editData:
    | boolean
    | Readonly<{
      fields: readonly Readonly<{ nodeId: string; fieldPath: string; label: string }>[];
    }>;
  readonly delegationDisplay?: "inline" | "linked" | "hidden-unless-failed";
  readonly singleAcquisitionPerSystemPerClaim?: true;
  readonly requiresInquiryReceipt?: NonNullable<WorkflowCapabilities["requiresInquiryReceipt"]>;
}

export interface DurableArtifactProjectionSpec<S> {
  readonly id: string;
  readonly source: Readonly<{ nodeId: keyof S & string; fieldPath: string }>;
  readonly keyFields: readonly [string, ...string[]];
  readonly sink: ArtifactSinkId;
  readonly blocking: true;
}

type OcrApprovedRecord = OcrApprovedSnapshot["records"][number];

export interface InputPreset<Input> {
  readonly id: string;
  readonly label: string;
  readonly value: Input;
}

interface WorkflowIdentitySpec<Input> {
  readonly matchKey: (input: Input) => string;
}

export interface WorkflowPresentationSpec<Input> {
  readonly hideSubject?: boolean;
  readonly keepGroup?: true;
  readonly savePreview?: import("./workflow-projections.js").PreviewPresentation;
  readonly title: (input: Input) => string;
  readonly subtitle?: (input: Input) => string | undefined;
}

export interface WorkflowDescriptor<
  InputSchema extends z.ZodType,
  ResultSchema extends z.ZodType,
  Nodes extends readonly GraphNodeBase[],
  Completion extends CompletionProgram | undefined,
  S extends Readonly<Record<string, AnyNodeEntry>>,
  D extends readonly (keyof S & string)[],
> {
  readonly id: WorkflowId;
  readonly version: number;
  readonly contractFingerprint: Fingerprint;
  readonly requiredWorkbookFields: readonly string[];
  readonly workbookReference?: WorkflowWorkbookRequirement["workbookReference"];
  readonly workbookCheck?: WorkflowWorkbookRequirement["workbookCheck"];
  readonly referenceKeys?: (input: z.output<InputSchema>) => readonly string[];
  readonly plannedOutputs?: (input: z.output<InputSchema>, references: readonly RunWorkbookReference[], omittedSteps?: readonly string[]) => readonly PlannedRunOutput[];
  readonly requiresOcrProvider?: (input: z.output<InputSchema>, omissions?: StepOmissions) => boolean;
  readonly approvedOcrRecordsRefusal?: (records: readonly OcrApprovedRecord[]) => ErrorCatalogCode | undefined;
  readonly code: string;
  readonly label: string;
  readonly sessionLabel?: string;
  readonly icon: IconName;
  readonly category: WorkflowCategory;
  readonly input: InputSchema;
  readonly canonicalInput: CanonicalInputSchema<InputSchema>;
  readonly protectedInputs?: readonly ProtectedInputDeclaration[];
  readonly result: WorkflowResultSpec<ResultSchema, InputSchema, S, D>;
  readonly inputSubject: InputSubject | ((input: z.output<InputSchema>) => InputSubject);
  readonly surface: SurfaceShape;
  readonly nodes: Nodes;
  readonly surfaces: WorkflowSurfaces;
  readonly verdicts?: readonly VerdictDefinition[];
  readonly completion?: Completion extends CompletionProgram
    ? SealedCompletionProgram<Completion>
    : undefined;
  readonly capabilities?: WorkflowCapabilitiesSpec;
  readonly rerunValues?: readonly RerunValueMappingSpec[];
  readonly failureCorrections?: readonly FailureCorrection[];
  readonly emptySweepCorrection?: NonNullable<AnyWorkflowDescriptor["emptySweepCorrection"]>;
  readonly rows?: readonly StartRowDeclaration[];
  readonly startRows: readonly StartRowDeclaration[];
  readonly stepLocks: readonly Readonly<{ step: string; reason: StepLockReason }>[];
  readonly details: readonly DetailProjectionSpec<S>[];
  readonly subjectProjection?: SubjectProjectionSpec<S>;
  readonly titleProjection?: ResultTitleProjection;
  readonly subtitleProjection?: ResultSubtitleProjection;
  readonly outcomeProjection?: OutcomeProjection;
  readonly timeline: readonly TimelineCategoryProjection[];
  readonly timelineDeclared: boolean;
  readonly stepOmissions: readonly StepOmissionSpec[];
  readonly summary?: string;
  readonly nodePurposes: readonly NodePurposeSpec[];
  readonly enqueue: EnqueuePolicy;
  readonly actions: WorkflowActionPolicy;
  readonly presets?: readonly InputPreset<z.input<InputSchema>>[];
  readonly identity: WorkflowIdentitySpec<z.output<InputSchema>>;
  readonly presentation: WorkflowPresentationSpec<z.output<InputSchema>>;
  readonly coordinator?: CoordinatorPolicy;
  readonly completionConsumes?: readonly CompletionConsumptionSpec[];
  readonly scenarios: readonly [ScenarioId, ...ScenarioId[]];
  readonly artifactProjections?: readonly DurableArtifactProjectionSpec<S>[];
}

export interface AnyWorkflowDescriptor {
  readonly presentation?: WorkflowPresentationSpec<never>;
  readonly id: WorkflowId;
  readonly version: number;
  readonly contractFingerprint: Fingerprint;
  readonly requiredWorkbookFields: readonly string[];
  readonly workbookReference?: WorkflowWorkbookRequirement["workbookReference"];
  readonly workbookCheck?: WorkflowWorkbookRequirement["workbookCheck"];
  readonly referenceKeys?: (input: never) => readonly string[];
  readonly plannedOutputs?: (input: never, references: readonly RunWorkbookReference[], omittedSteps?: readonly string[]) => readonly PlannedRunOutput[];
  readonly approvedOcrRecordsRefusal?: (records: readonly OcrApprovedRecord[]) => ErrorCatalogCode | undefined;
  readonly code: string;
  readonly label: string;
  readonly sessionLabel?: string;
  readonly icon: IconName;
  readonly category: WorkflowCategory;
  readonly input: z.ZodType;
  readonly canonicalInput: z.ZodType;
  readonly protectedInputs?: readonly ProtectedInputDeclaration[];
  readonly inputSubject: InputSubject | ((input: never) => InputSubject);
  readonly surface: SurfaceShape;
  readonly nodes: readonly GraphNodeBase[];
  readonly surfaces: WorkflowSurfaces;
  readonly verdicts?: readonly VerdictDefinition[];
  readonly completion?: Readonly<{ kind: "sealed-completion-program"; mode: string; gate: string }>;
  readonly capabilities?: WorkflowCapabilitiesSpec;
  readonly rerunValues?: readonly RerunValueMappingSpec[];
  readonly failureCorrections?: readonly FailureCorrection[];
  readonly emptySweepCorrection?: Readonly<{ sweepNode: string; lookupNode: string }>;
  readonly rows?: readonly StartRowDeclaration[];
  readonly startRows: readonly StartRowDeclaration[];
  readonly stepLocks: readonly Readonly<{ step: string; reason: StepLockReason }>[];
  readonly details: readonly z.input<typeof DetailProjectionSpecRuntimeSchema>[];
  readonly subjectProjection?: Readonly<{ nodeId: string; fieldPath: string; eidFieldPath?: string }>;
  readonly titleProjection?: ResultTitleProjection;
  readonly subtitleProjection?: ResultSubtitleProjection;
  readonly outcomeProjection?: OutcomeProjection;
  readonly timeline: readonly Readonly<{
    description?: string;
    operatorFields?: readonly WorkflowOperatorField[];
    system?: z.input<typeof BrowserSystemIdSchema> | "local";
    key: string;
    label: string;
    selection?: Readonly<{ inputField: string; selectedWhen: boolean }>;
    nodes: readonly Readonly<{ id: string; label: string }>[];
  }>[];
  readonly timelineDeclared: boolean;
  readonly stepOmissions: readonly StepOmissionSpec[];
  readonly summary?: string;
  readonly nodePurposes: readonly Readonly<{ nodeId: string; purpose: string }>[];
  readonly enqueue: EnqueuePolicy;
  readonly actions: WorkflowActionPolicy;
  readonly coordinator?: CoordinatorPolicy;
  readonly completionConsumes?: readonly CompletionConsumptionSpec[];
  readonly scenarios: readonly [ScenarioId, ...ScenarioId[]];
  readonly artifactProjections?: readonly Readonly<{
    id: string;
    source: Readonly<{ nodeId: string; fieldPath: string }>;
    keyFields: readonly [string, ...string[]];
    sink: ArtifactSinkId;
    blocking: true;
  }>[];
}

export interface WorkflowProjections {
  readonly requiredWorkbookFields: readonly string[];
  readonly workbookReference?: WorkflowWorkbookRequirement["workbookReference"];
  readonly workbookCheck?: WorkflowWorkbookRequirement["workbookCheck"];
  readonly steps: readonly StepProjection[];
  readonly gates: readonly GateProjectionDefinition[];
  readonly systems: readonly string[];
  readonly requires: readonly string[];
  readonly coveragePoints: readonly GraphCoveragePoint[];
  readonly scenarios: readonly ScenarioId[];
  readonly contracts: readonly AnyTaskContract[];
  readonly dryRun: WorkflowDryRunSupport;
}

type WorkflowLocalDryRunSupport =
  | Readonly<{
    state: "supported";
    firstTransactionNodeId: string;
  }>
  | Readonly<{
    state: "supported";
    firstPublicationNodeId: string;
  }>
  | Readonly<{ state: "unsupported"; reason: "no-transaction-node" }>
  | Readonly<{
    state: "unsupported";
    reason: "node-declares-unsupported";
    nodeId: string;
  }>;

export type WorkflowDryRunSupport = WorkflowLocalDryRunSupport
  | Readonly<{ state: "supported"; firstDelegationNodeId: string }>
  | Readonly<{ state: "unsupported"; reason: "descendant-declares-unsupported"; workflowId: string; nodeId: string }>;

export function workflowDryRunSupport(descriptor: AnyWorkflowDescriptor): WorkflowDryRunSupport {
  return projectionStateOf(descriptor).support;
}

export function workflowPreviewDependencyIds(descriptor: AnyWorkflowDescriptor, steps: readonly RunPreviewStep[]): readonly NodeId[] {
  const support = workflowDryRunSupport(descriptor);
  if (support.state !== "supported") throw new Error("workflow-preview-unsupported");
  const nodes = descriptorRuntimeNodes(descriptor);
  const boundaryId = "firstTransactionNodeId" in support ? support.firstTransactionNodeId
    : "firstPublicationNodeId" in support ? support.firstPublicationNodeId : support.firstDelegationNodeId;
  const boundary = nodes.find(node => node.id === boundaryId);
  if (boundary === undefined) throw new Error("workflow-preview-boundary-unavailable");
  const unavailable = new Set(steps.filter(step => step.state === "unavailable").map(step => step.nodeId));
  const exercised = new Set(steps.filter(step => step.state === "exercised" || step.state === "delegation-preview").map(step => step.nodeId));
  return [...new Set([...boundary.dependsOn.filter(id => !unavailable.has(id)),
    ...nodes.filter(node => (node.kind === "task" || node.kind === "child-run") && exercised.has(node.id)).map(node => node.id),
  ])];
}

export interface WorkflowPlanning {
  readonly requiredWorkbookFields: readonly string[];
  readonly workbookReference?: WorkflowWorkbookRequirement["workbookReference"];
  readonly workbookCheck?: WorkflowWorkbookRequirement["workbookCheck"];
  readonly plannedOutputs: (parsed: unknown, references: readonly RunWorkbookReference[], omittedSteps?: readonly string[]) => readonly PlannedRunOutput[];
  readonly requiresOcrProvider: (parsed: unknown, omissions?: StepOmissions) => boolean;
  readonly parseInput: (raw: unknown) => Readonly<{ input: unknown; lookups: readonly WorkbookReferenceLookup[] }>;
  readonly parseCanonicalInput: (value: unknown) => unknown;
  readonly matchKey: (parsed: unknown) => string;
  readonly title: (parsed: unknown) => string;
  readonly subtitle: (parsed: unknown) => string | undefined;
  readonly inputSubject: (parsed: unknown) => InputSubject;
}

interface WorkflowProjectionState {
  readonly projections: WorkflowProjections;
  readonly ownDryRun: WorkflowLocalDryRunSupport;
  support: WorkflowDryRunSupport;
  targets?: ReadonlyMap<string, AnyWorkflowDescriptor>;
}
const PROJECTIONS = new WeakMap<object, WorkflowProjectionState>();
function projectionStateOf(descriptor: object): WorkflowProjectionState {
  const state = PROJECTIONS.get(descriptor);
  if (state === undefined) throw new Error("workflow projections require the exact object returned by defineWorkflowDescriptor");
  return state;
}
const PLANNING = new WeakMap<object, WorkflowPlanning>();
const RUNTIME_NODES = new WeakMap<object, readonly RuntimeFlowNode[]>();
const TERMINAL_RESULTS = new WeakMap<object, WorkflowTerminalResultExecution>();
const { sealTerminalRecord, assertWorkflowRunResultAuthorization } = createTerminalResultAuthority();
export { assertWorkflowRunResultAuthorization };

const {
  bindWorkflowDelegationTargets, workflowDelegatedDescriptor, authorizeWorkflowDelegationRefresh,
  assertWorkflowDelegationRefreshAuthorization, workflowDelegationAccounting,
} = createWorkflowDelegation({ projectionStateOf, descriptorRuntimeNodes, workflowDryRunSupport, workflowTerminalResultExecution });
export {
  bindWorkflowDelegationTargets, workflowDelegatedDescriptor, authorizeWorkflowDelegationRefresh,
  assertWorkflowDelegationRefreshAuthorization, workflowDelegationAccounting,
};

export function workflowPlanning(descriptor: object): WorkflowPlanning {
  const planning = PLANNING.get(descriptor);
  if (planning === undefined) {
    throw new Error("workflow planning is only available for a descriptor built by defineWorkflowDescriptor");
  }
  return planning;
}

export function workflowProjections(descriptor: object): WorkflowProjections {
  return projectionStateOf(descriptor).projections;
}

export function workflowTerminalResultExecution<
  InputSchema extends z.ZodType,
  ResultSchema extends z.ZodType,
  Nodes extends readonly GraphNodeBase[],
  Completion extends CompletionProgram | undefined,
  S extends Readonly<Record<string, AnyNodeEntry>>,
  D extends readonly (keyof S & string)[],
>(descriptor: WorkflowDescriptor<InputSchema, ResultSchema, Nodes, Completion, S, D>):
  WorkflowTerminalResultExecution<z.output<InputSchema>, OutputsOf<Pick<S, D[number]>>, z.input<ResultSchema>>;
export function workflowTerminalResultExecution(descriptor: object): WorkflowTerminalResultExecution;
export function workflowTerminalResultExecution(descriptor: object): unknown {
  const execution = TERMINAL_RESULTS.get(descriptor);
  if (execution === undefined) {
    throw new Error("workflow terminal results require the exact object returned by defineWorkflowDescriptor");
  }
  return execution;
}

export function defineWorkflowDescriptor<
  InputSchema extends z.ZodType,
  ResultSchema extends z.ZodType,
  const Nodes extends readonly GraphNodeBase[],
  Completion extends CompletionProgram | undefined,
  S extends Readonly<Record<string, AnyNodeEntry>>,
  const D extends readonly (keyof S & string)[],
>(
  spec: WorkflowDescriptorSpec<InputSchema, ResultSchema, Nodes, Completion, S, D>,
): WorkflowDescriptor<InputSchema, ResultSchema, Nodes, Completion, S, D> {
  const { descriptor, graph, workbook, referenceKeys, omissionOfNode } = compileDescriptor(spec);
  const { steps, gates, systems, requires, nodes, scenarios, contracts, dryRun } = graph;
  const { requiredWorkbookFields, workbookReference, workbookCheck } = workbook;
  PROJECTIONS.set(descriptor, { ownDryRun: dryRun, support: dryRun, projections: Object.freeze({
    requiredWorkbookFields,
    ...(workbookReference === undefined ? {} : { workbookReference }),
    ...(workbookCheck === undefined ? {} : { workbookCheck }),
    steps,
    gates,
    systems,
    requires,
    coveragePoints: deriveGraphCoveragePoints(nodes),
    scenarios,
    get dryRun() { return workflowDryRunSupport(descriptor); },
    contracts: Object.freeze(contracts),
  }) });
  PLANNING.set(descriptor, createPlanning<InputSchema>(spec, workbook, referenceKeys));
  RUNTIME_NODES.set(descriptor, nodes);
  TERMINAL_RESULTS.set(descriptor, createResultExecution(spec, {
    descriptor, nodes, omissionOfNode, sealTerminalRecord, workflowDryRunSupport, workflowPreviewDependencyIds,
    targets: () => projectionStateOf(descriptor).targets,
  }));
  return descriptor;
}

export function descriptorRuntimeNodes(descriptor: AnyWorkflowDescriptor): readonly RuntimeFlowNode[] {
  const nodes = RUNTIME_NODES.get(descriptor);
  if (nodes === undefined) {
    throw new Error("workflow runtime nodes require the exact object returned by defineWorkflowDescriptor");
  }
  return nodes;
}

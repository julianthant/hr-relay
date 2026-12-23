import type { DryRunBinding, DryRunScope } from "../models/workflow/dry-run.js";
import type { ProtectedInputBinding } from "../models/write-safety/protected-input.js";
import type { z } from "zod";
import type { AnyCommitTaskContract, AnyPrepareTaskContract, AnyReadTaskContract, AnyTaskContract } from "../models/task/task-contract.js";
import type { DelegationEdgeId, ItemId, NodeId, StableRecordId } from "../rules/identity/ids.js";
import type { RetryPolicy } from "../models/sessions/session.js";
import type { NodeConditionSpec } from "../models/workflow/node-condition.js";
import type {
  AnyWorkflowRef, ChildRunIdentityContext, BranchNode, ChildRunNode, ChildRunOutcome,
  ChildrenGateNode, DelegationManifestRef, DelegationPolicy, ExternalGateNode, ExternalGateSource,
  GraphNodeBase, OperatorGateNode, ParallelNode, TaskStepNode, TransactionNode,
  TypedTransactionOutcome, WorkflowGateSource,
} from "../models/workflow/graph.js";
import { makeBuilder, type FlowDecoration, type FlowInstrumentation } from "./flow-builder.js";

export interface NodeEntry<
  Out,
  Cond extends boolean,
  Contracts extends readonly AnyTaskContract[],
> {
  readonly output: Out;
  readonly conditional: Cond;
  readonly contracts: Contracts;
}
export type AnyNodeEntry = NodeEntry<unknown, boolean, readonly AnyTaskContract[]>;

export type OutputsOf<S> = {
  readonly [K in keyof S]: S[K] extends NodeEntry<infer Out, infer Cond, readonly AnyTaskContract[]>
    ? Out | (Cond extends true ? undefined : never)
    : never;
};

export interface FlowScope<InputSchema extends z.ZodType, S> {
  readonly dryRun?: DryRunScope;
  readonly input: z.output<InputSchema>;
  readonly protectedInputBindings?: readonly ProtectedInputBinding[];
  readonly outputs: OutputsOf<S>;
  readonly asserted?: readonly string[];
}
export type TerminalWorkflowScope<InputSchema extends z.ZodType, S> = FlowScope<InputSchema, S>;

type ScopeFor<InputSchema extends z.ZodType, S, D extends readonly (keyof S & string)[]> =
  FlowScope<InputSchema, Pick<S, D[number]>>;

type HasWhen<O> = "when" extends keyof O ? true : false;

export type ContractIdsOf<Entry> =
  Entry extends NodeEntry<unknown, boolean, infer Contracts extends readonly AnyTaskContract[]>
    ? Contracts[number]["id"]
    : never;
export type ContractById<Entry, Id> =
  Entry extends NodeEntry<unknown, boolean, infer Contracts extends readonly AnyTaskContract[]>
    ? Extract<Contracts[number], { readonly id: Id }>
    : never;

export interface StepOpts<
  InputSchema extends z.ZodType,
  S,
  C extends AnyReadTaskContract,
  D extends readonly (keyof S & string)[],
> {
  readonly label?: string;
  readonly dependsOn: D;
  readonly bind: (scope: ScopeFor<InputSchema, S, D>) => z.input<C["input"]>;
  readonly when?: NodeConditionSpec;
  readonly replay: "checkpoint" | "always-rerun";
  readonly dryRun?: "stop-before-publish";
}

export interface TransactionOpts<
  InputSchema extends z.ZodType,
  S,
  P extends AnyPrepareTaskContract,
  C extends AnyCommitTaskContract,
  D extends readonly (keyof S & string)[],
> {
  readonly label?: string;
  readonly dependsOn: D;
  readonly prepare: Readonly<{ uses: P; bind: (scope: ScopeFor<InputSchema, S, D>) => z.input<P["input"]> }>;
  readonly commit: Readonly<{ uses: C; bind: (scope: ScopeFor<InputSchema, S, D>) => z.input<C["input"]> }>;
  readonly dryRun: "stop-after-prepare" | "unsupported";
  readonly previewBind?: (scope: ScopeFor<InputSchema, S, D>) => DryRunBinding | undefined;
  readonly probePolicy: "always" | "retries-and-recovery-only";
  readonly onAbsence?: "stay-parked";
  readonly probeToFenceMaxMs: number;
  readonly retryBeforeFence?: RetryPolicy;
}

export type BranchCases = Readonly<Record<string, readonly string[]>>;
export interface BranchOpts<
  InputSchema extends z.ZodType,
  S,
  Cases extends BranchCases,
  D extends readonly (keyof S & string)[],
> {
  readonly label?: string;
  readonly dependsOn: D;
  readonly choose: (scope: ScopeFor<InputSchema, S, D>) => keyof Cases & string;
  readonly cases: Cases;
}

export type ParallelBranches = readonly Readonly<{
  id: string;
  nodes: readonly string[];
}>[];

export type ChildRunOpts<
  InputSchema extends z.ZodType,
  S,
  Target extends AnyWorkflowRef,
  D extends readonly (keyof S & string)[],
> =
  | Readonly<{
    label?: string;
    dependsOn: D;
    sourceRecordIds?: (scope: ScopeFor<InputSchema, S, D>) => readonly (readonly StableRecordId[])[];
    edgeId: DelegationEdgeId;
    cardinality: "one";
    bind: (scope: ScopeFor<InputSchema, S, D>) => z.input<Target["input"]>;
    deriveChildItemId: (input: z.output<Target["input"]>, context: ChildRunIdentityContext) => ItemId;
    await: "terminal";
    join: "one";
    policy: DelegationPolicy;
  }>
  | Readonly<{
    label?: string;
    dependsOn: D;
    sourceRecordIds?: (scope: ScopeFor<InputSchema, S, D>) => readonly (readonly StableRecordId[])[];
    edgeId: DelegationEdgeId;
    cardinality: "many";
    bind: (scope: ScopeFor<InputSchema, S, D>) => readonly z.input<Target["input"]>[];
    deriveChildItemId: (input: z.output<Target["input"]>, context: ChildRunIdentityContext) => ItemId;
    await: "terminal";
    join: "all" | "all-settled";
    policy: DelegationPolicy;
  }>
  | Readonly<{
    label?: string;
    dependsOn: D;
    sourceRecordIds?: (scope: ScopeFor<InputSchema, S, D>) => readonly (readonly StableRecordId[])[];
    edgeId: DelegationEdgeId;
    cardinality: "one" | "many";
    bind: (scope: ScopeFor<InputSchema, S, D>) =>
      z.input<Target["input"]> | readonly z.input<Target["input"]>[];
    deriveChildItemId: (input: z.output<Target["input"]>, context: ChildRunIdentityContext) => ItemId;
    await: "none";
    join: "none";
    policy: DelegationPolicy;
  }>;

type GateDecl<S, D extends readonly (keyof S & string)[]> =
  | Readonly<{
    dependsOn: D;
    label: string;
    statusKey?: string;
    resolvedBy: "operator";
    when?: NodeConditionSpec;
    result: z.ZodType;
    subscribes?: never;
    resolve?: never;
  }>
  | Readonly<{
    dependsOn: D;
    label: string;
    statusKey?: string;
    resolvedBy: "children-terminal";
    subscribes: WorkflowGateSource<AnyWorkflowRef, z.ZodType>;
    result: z.ZodType;
    resolve: (event: never) => unknown;
  }>
  | Readonly<{
    dependsOn: D;
    label: string;
    statusKey?: string;
    resolvedBy: "external";
    subscribes: ExternalGateSource<z.ZodType>;
    result: z.ZodType;
    resolve: (event: never) => unknown;
  }>;

export type ChildRunOutput<
  Target extends AnyWorkflowRef,
  O extends { readonly await: "none" | "terminal"; readonly cardinality: "one" | "many" },
> = O["await"] extends "none"
  ? DelegationManifestRef
  : O["cardinality"] extends "one"
    ? ChildRunOutcome<Target>
    : readonly ChildRunOutcome<Target>[];

type BranchOutput<Cases extends Readonly<Record<string, readonly string[]>>> =
  Readonly<{ selected: keyof Cases & string }>;

type ParallelOutput<B extends ParallelBranches> =
  Readonly<{
    join: "all" | "all-settled";
    branches: Readonly<{ [K in B[number]["id"]]: readonly string[] }>;
  }>;

type GateOutput<Decl extends { readonly result: z.ZodType }> = z.output<Decl["result"]>;

export type AppendTaskNode<
  Nodes extends readonly GraphNodeBase[],
  InputSchema extends z.ZodType,
  S,
  C extends AnyReadTaskContract,
  D extends readonly (keyof S & string)[],
> = readonly [...Nodes, TaskStepNode<ScopeFor<InputSchema, S, D>, C>];

export type AppendTransactionNode<
  Nodes extends readonly GraphNodeBase[],
  InputSchema extends z.ZodType,
  S,
  P extends AnyPrepareTaskContract,
  C extends AnyCommitTaskContract,
  D extends readonly (keyof S & string)[],
> = readonly [...Nodes, TransactionNode<ScopeFor<InputSchema, S, D>, P, C>];

type AppendBranchNode<
  Nodes extends readonly GraphNodeBase[],
  InputSchema extends z.ZodType,
  S,
  Cases extends BranchCases,
  D extends readonly (keyof S & string)[],
> = readonly [
  ...Nodes,
  BranchNode<ScopeFor<InputSchema, S, D>, { readonly [K in keyof Cases]: readonly NodeId[] }>,
];

type AppendParallelNode<Nodes extends readonly GraphNodeBase[]> =
  readonly [...Nodes, ParallelNode];

export type AppendChildRunNode<
  Nodes extends readonly GraphNodeBase[],
  InputSchema extends z.ZodType,
  S,
  Target extends AnyWorkflowRef,
  D extends readonly (keyof S & string)[],
> = readonly [...Nodes, ChildRunNode<ScopeFor<InputSchema, S, D>, Target>];

type AppendGateNode<
  Nodes extends readonly GraphNodeBase[],
  Decl extends { readonly resolvedBy: string; readonly result: z.ZodType },
> = readonly [
  ...Nodes,
  Decl["resolvedBy"] extends "operator"
    ? OperatorGateNode<Decl["result"]>
    : Decl["resolvedBy"] extends "children-terminal"
      ? ChildrenGateNode<WorkflowGateSource<AnyWorkflowRef, z.ZodType>, Decl["result"]>
      : ExternalGateNode<ExternalGateSource<z.ZodType>, Decl["result"]>,
];

export interface WorkflowResultSpec<
  ResultSchema extends z.ZodType,
  InputSchema extends z.ZodType,
  S,
  D extends readonly (keyof S & string)[],
> {
  readonly schema: ResultSchema;
  readonly dependsOn: D;
  readonly derive: (scope: TerminalWorkflowScope<InputSchema, Pick<S, D[number]>>) =>
    z.input<ResultSchema>;
}

export interface TaskHooks<C extends AnyTaskContract> {
  readonly before?: (input: z.output<C["input"]>) => void;
  readonly after?: (output: z.output<C["output"]>) => void;
  readonly onError?: (error: unknown) => void;
}

export interface FlowBuilder<
  InputSchema extends z.ZodType,
  S extends Readonly<Record<string, AnyNodeEntry>>,
  Nodes extends readonly GraphNodeBase[],
> {
  step<
    Id extends string,
    C extends AnyReadTaskContract,
    const D extends readonly (keyof S & string)[],
    O extends StepOpts<InputSchema, S, C, D>,
  >(
    id: Id,
    contract: C,
    opts: O,
  ): FlowBuilder<
    InputSchema,
    S & { readonly [K in Id]: NodeEntry<z.output<C["output"]>, HasWhen<O>, readonly [C]> },
    AppendTaskNode<Nodes, InputSchema, S, C, D>
  >;

  transaction<
    Id extends string,
    P extends AnyPrepareTaskContract,
    C extends AnyCommitTaskContract,
    const D extends readonly (keyof S & string)[],
  >(
    id: Id,
    pair: TransactionOpts<InputSchema, S, P, C, D>,
  ): FlowBuilder<
    InputSchema,
    S & { readonly [K in Id]: NodeEntry<TypedTransactionOutcome<C>, false, readonly [P, C]> },
    AppendTransactionNode<Nodes, InputSchema, S, P, C, D>
  >;

  branch<
    Id extends string,
    const Cases extends BranchCases,
    const D extends readonly (keyof S & string)[],
  >(
    id: Id,
    opts: BranchOpts<InputSchema, S, Cases, D>,
  ): FlowBuilder<
    InputSchema,
    S & { readonly [K in Id]: NodeEntry<BranchOutput<Cases>, false, readonly []> },
    AppendBranchNode<Nodes, InputSchema, S, Cases, D>
  >;

  parallel<Id extends string, const B extends ParallelBranches>(
    id: Id,
    branches: B,
    opts: Readonly<{ join: "all" | "all-settled"; dependsOn?: readonly (keyof S & string)[] }>,
  ): FlowBuilder<
    InputSchema,
    S & { readonly [K in Id]: NodeEntry<ParallelOutput<B>, false, readonly []> },
    AppendParallelNode<Nodes>
  >;

  childRun<
    Id extends string,
    T extends AnyWorkflowRef,
    const D extends readonly (keyof S & string)[],
    O extends ChildRunOpts<InputSchema, S, T, D>,
  >(
    id: Id,
    target: T,
    opts: O,
  ): FlowBuilder<
    InputSchema,
    S & { readonly [K in Id]: NodeEntry<ChildRunOutput<T, O>, false, readonly []> },
    AppendChildRunNode<Nodes, InputSchema, S, T, D>
  >;

  gate<
    Id extends string,
    const D extends readonly (keyof S & string)[],
    const Decl extends GateDecl<S, D>,
  >(
    id: Id,
    decl: Decl,
  ): FlowBuilder<
    InputSchema,
    S & { readonly [K in Id]: NodeEntry<GateOutput<Decl>, HasWhen<Decl>, readonly []> },
    AppendGateNode<Nodes, Decl>
  >;

  decorate<Id extends keyof S & string, ContractId extends ContractIdsOf<S[Id]>>(
    id: Id,
    contractId: ContractId,
    hooks: TaskHooks<ContractById<S[Id], ContractId>>,
    label: string,
  ): FlowBuilder<InputSchema, S, Nodes>;

  instrument(hooks: TaskHooks<AnyTaskContract>, label: string): FlowBuilder<InputSchema, S, Nodes>;

  build<ResultSchema extends z.ZodType, const D extends readonly (keyof S & string)[]>(
    result: WorkflowResultSpec<ResultSchema, InputSchema, S, D>,
  ): BuiltFlow<InputSchema, ResultSchema, Nodes, S, D>;
}

export interface BuiltFlow<
  InputSchema extends z.ZodType,
  ResultSchema extends z.ZodType,
  Nodes extends readonly GraphNodeBase[],
  S extends Readonly<Record<string, AnyNodeEntry>>,
  D extends readonly (keyof S & string)[],
> {
  readonly input: InputSchema;
  readonly nodes: Nodes;
  readonly result: WorkflowResultSpec<ResultSchema, InputSchema, S, D>;
  readonly decorations: readonly FlowDecoration[];
  readonly instrumentation: readonly FlowInstrumentation[];
}

export function flow<InputSchema extends z.ZodType>(
  input: InputSchema,
): FlowBuilder<InputSchema, Record<never, never>, readonly []> {
  return makeBuilder({
    input,
    nodes: [],
    decorations: [],
    instrumentation: [],
  }) as FlowBuilder<InputSchema, Record<never, never>, readonly []>;
}

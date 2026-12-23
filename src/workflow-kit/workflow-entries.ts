import type { WorkflowStepReview } from "../models/workflow/review-spec.js";
import type { StableRecordId } from "../rules/identity/ids.js";
import type { DryRunBinding, DryRunScope } from "../models/workflow/dry-run.js";
import type { ProtectedInputBinding } from "../models/write-safety/protected-input.js";
import type { z } from "zod";
import type { RetryPolicy } from "../models/sessions/session.js";
import type { AnyCommitTaskContract, AnyPrepareTaskContract, AnyReadTaskContract } from "../models/task/task-contract.js";
import type { ChildVisibility, DelegationPolicy } from "../models/workflow/delegation-policy.js";
import type { AnyWorkflowRef, ChildRunIdentityContext, ChildRunOutcome, DelegationManifestRef, TypedTransactionOutcome } from "../models/workflow/graph.js";
import type { NodeConditionSpec } from "../models/workflow/node-condition.js";
import type { WorkflowOperatorField } from "../models/workflow/presentation.js";
import type { StepLockReason, StepManualDeclaration } from "../models/workflow/step-omission.js";
import type { ItemId } from "../rules/identity/ids.js";
import { BrowserSystemIdSchema } from "../rules/identity/ids.js";

export type WorkflowEntryKind = "task" | "parallel" | "delegate" | "gate" | "transaction" | "branch";
export const GROUP_OWNER = Symbol("workflow-group-owner");

export interface WorkflowTimelineGroup {
  readonly description?: string;
  readonly review?: WorkflowStepReview;
  readonly operatorFields?: readonly WorkflowOperatorField[];
  readonly system?: z.input<typeof BrowserSystemIdSchema> | "local";
  readonly key: string;
  readonly label: string;
  readonly manual?: StepManualDeclaration;
  readonly selection?: Readonly<{ inputField: string; selectedWhen: boolean }>;
  readonly locked?: StepLockReason;
  readonly [GROUP_OWNER]?: WorkflowTimelineGroup;
}

export type WorkflowGroupOptions = Readonly<Partial<Pick<WorkflowTimelineGroup, "manual" | "locked" | "description" | "system" | "operatorFields" | "review">>>;

export interface WorkflowEntry<
  Id extends string = string,
  Output = unknown,
  Conditional extends boolean = boolean,
> {
  readonly entryKind: "workflow-entry";
  readonly kind: WorkflowEntryKind;
  readonly id: Id;
  readonly step?: WorkflowTimelineGroup;
  readonly references: readonly AnyWorkflowEntry[];
  readonly contracts: readonly (AnyReadTaskContract | AnyPrepareTaskContract | AnyCommitTaskContract)[];
  readonly _output?: Output;
  readonly _conditional?: Conditional;
}

export type AnyWorkflowEntry = WorkflowEntry<string, unknown, boolean>;

type EntryOutput<Entry> = Entry extends WorkflowEntry<string, infer Output, infer Conditional>
  ? Output | (Conditional extends true ? undefined : never)
  : never;

type EntryOutputs<References extends readonly AnyWorkflowEntry[]> = {
  readonly [Reference in References[number] as Reference["id"]]: EntryOutput<Reference>;
};

export interface WorkflowEntryScope<
  InputSchema extends z.ZodType,
  References extends readonly AnyWorkflowEntry[],
> {
  readonly input: z.output<InputSchema>;
  readonly dryRun?: DryRunScope;
  readonly protectedInputBindings?: readonly ProtectedInputBinding[];
  readonly outputs: EntryOutputs<References>;
  readonly asserted?: readonly string[];
}

type HasWhen<Identity> = "when" extends keyof Identity ? true : false;

export interface StepOwned {
  readonly step?: WorkflowTimelineGroup;
}

export interface TaskEntryIdentity<
  Id extends string = string,
  Contract extends AnyReadTaskContract = AnyReadTaskContract,
> extends StepOwned {
  readonly id: Id;
  readonly contract: Contract;
  readonly label?: string;
  readonly replay: "checkpoint" | "always-rerun";
  readonly when?: NodeConditionSpec;
  readonly dryRun?: "stop-before-publish";
}

export interface BranchEntryIdentity<
  Id extends string = string,
  Cases extends Readonly<Record<string, readonly string[]>> = Readonly<Record<string, readonly string[]>>,
> extends StepOwned {
  readonly id: Id;
  readonly label?: string;
  readonly cases: Cases;
}

export interface GateEntryIdentity<
  Id extends string = string,
  Result extends z.ZodType = z.ZodType,
> extends StepOwned {
  readonly id: Id;
  readonly label: string;
  readonly statusKey?: string;
  readonly result: Result;
  readonly when?: NodeConditionSpec;
}

export interface TransactionEntryIdentity<
  Id extends string = string,
  Prepare extends AnyPrepareTaskContract = AnyPrepareTaskContract,
  Commit extends AnyCommitTaskContract = AnyCommitTaskContract,
> extends StepOwned {
  readonly id: Id;
  readonly label?: string;
  readonly prepare: Prepare;
  readonly commit: Commit;
  readonly dryRun: "stop-after-prepare" | "unsupported";
  readonly probePolicy: "always" | "retries-and-recovery-only";
  readonly onAbsence?: "stay-parked";
  readonly probeToFenceMaxMs: number;
  readonly retryBeforeFence?: RetryPolicy;
}

export interface ParallelEntryIdentity<Id extends string = string> extends StepOwned {
  readonly id: Id;
  readonly label?: string;
  readonly join: "all" | "all-settled";
  readonly failure: "fail-fast";
}

export interface ParallelBranchDeclaration<
  Id extends string = string,
  Leaves extends readonly AnyWorkflowEntry[] = readonly AnyWorkflowEntry[],
> {
  readonly id: Id;
  readonly leaves: Leaves;
}

export type ParallelEntryOutput<Branches extends readonly ParallelBranchDeclaration[]> = Readonly<{
  join: "all";
  branches: Readonly<{ [Branch in Branches[number] as Branch["id"]]: readonly string[] }>;
}>;

export interface DelegateEntryIdentity<
  Id extends string = string,
  Target extends AnyWorkflowRef = AnyWorkflowRef,
> extends StepOwned {
  readonly id: Id;
  readonly label?: string;
  readonly target: Target;
  readonly edgeId: string;
  readonly cardinality: "one" | "many";
  readonly await: "none" | "terminal";
  readonly join: "one" | "all" | "all-settled" | "none";
  readonly policy: Omit<DelegationPolicy, "visibility"> & { readonly visibility?: ChildVisibility };
}

export type DelegateEntryOutput<
  Target extends AnyWorkflowRef,
  Identity extends { readonly await: "none" | "terminal"; readonly cardinality: "one" | "many" },
> = Identity["await"] extends "none"
  ? DelegationManifestRef
  : Identity["cardinality"] extends "one"
    ? ChildRunOutcome<Target>
    : readonly ChildRunOutcome<Target>[];

type GateConditional<Identity> = HasWhen<Identity>;

export interface TaskEntry<Id extends string, Output, Conditional extends boolean>
  extends WorkflowEntry<Id, Output, Conditional> {
  readonly kind: "task";
  readonly contract: AnyReadTaskContract;
  readonly label?: string;
  readonly replay: "checkpoint" | "always-rerun";
  readonly when?: NodeConditionSpec;
  readonly dryRun?: "stop-before-publish";
  readonly bind: (scope: unknown) => unknown;
}

export interface TransactionEntry<Id extends string, Output> extends WorkflowEntry<Id, Output, false> {
  readonly kind: "transaction";
  readonly prepareContract: AnyPrepareTaskContract;
  readonly commitContract: AnyCommitTaskContract;
  readonly label?: string;
  readonly dryRun: "stop-after-prepare" | "unsupported";
  readonly probePolicy: "always" | "retries-and-recovery-only";
  readonly onAbsence?: "stay-parked";
  readonly probeToFenceMaxMs: number;
  readonly retryBeforeFence?: RetryPolicy;
  readonly previewBind?: (scope: unknown) => DryRunBinding | undefined;
  readonly prepareBind: (scope: unknown) => unknown;
  readonly commitBind: (scope: unknown) => unknown;
}

export interface GateEntry<Id extends string, Output, Conditional extends boolean>
  extends WorkflowEntry<Id, Output, Conditional> {
  readonly kind: "gate";
  readonly label: string;
  readonly statusKey?: string;
  readonly result: z.ZodType;
  readonly when?: NodeConditionSpec;
}

export interface ParallelEntry<Id extends string, Output> extends WorkflowEntry<Id, Output, false> {
  readonly kind: "parallel";
  readonly label?: string;
  readonly join: "all";
  readonly failure: "fail-fast";
  readonly branches: readonly Readonly<{ id: string; leaves: readonly (TaskEntry<string, unknown, boolean> | DelegateEntry<string, unknown>)[] }>[];
}

export interface DelegateEntry<Id extends string, Output> extends WorkflowEntry<Id, Output, false> {
  readonly kind: "delegate";
  readonly sourceRecordIds?: (scope: unknown) => readonly (readonly StableRecordId[])[];
  readonly label?: string;
  readonly target: AnyWorkflowRef;
  readonly edgeId: string;
  readonly cardinality: "one" | "many";
  readonly await: "none" | "terminal";
  readonly join: "one" | "all" | "all-settled" | "none";
  readonly policy: DelegationPolicy;
  readonly bind: (scope: unknown) => unknown;
  readonly deriveChildItemId: (input: unknown, context: ChildRunIdentityContext) => ItemId;
}

export interface BranchEntry extends WorkflowEntry<string, { readonly selected: string }, false> {
  readonly kind: "branch";
  readonly label?: string;
  readonly cases: Readonly<Record<string, readonly string[]>>;
  readonly choose: (scope: unknown) => string;
}

export type RuntimeEntry =
  | BranchEntry
  | TaskEntry<string, unknown, boolean>
  | TransactionEntry<string, unknown>
  | GateEntry<string, unknown, boolean>
  | ParallelEntry<string, unknown>
  | DelegateEntry<string, unknown>;

export type WorkflowTimelineTuple = readonly [WorkflowTimelineGroup, readonly AnyWorkflowEntry[]];

export interface WorkflowResultDeclaration<
  InputSchema extends z.ZodType = z.ZodType,
  ResultSchema extends z.ZodType = z.ZodType,
> {
  readonly schema: ResultSchema;
  readonly references: readonly AnyWorkflowEntry[];
  readonly derive: (scope: unknown) => z.input<ResultSchema>;
  readonly _input?: InputSchema;
}

export interface WorkflowAuthor<InputSchema extends z.ZodType> {
  group(
    this: void,
    step: WorkflowTimelineGroup,
    options: WorkflowGroupOptions,
  ): WorkflowTimelineGroup;

  branch<
    const Identity extends BranchEntryIdentity,
    const References extends readonly AnyWorkflowEntry[],
  >(
    this: void,
    identity: Identity,
    references: References,
    choose: (scope: WorkflowEntryScope<InputSchema, References>) => keyof Identity["cases"] & string,
  ): WorkflowEntry<Identity["id"], { readonly selected: keyof Identity["cases"] & string }, false>;

  task<
    const Identity extends TaskEntryIdentity,
    const References extends readonly AnyWorkflowEntry[],
  >(
    this: void,
    identity: Identity,
    references: References,
    bind: (scope: WorkflowEntryScope<InputSchema, References>) => z.input<Identity["contract"]["input"]>,
  ): WorkflowEntry<Identity["id"], z.output<Identity["contract"]["output"]>, HasWhen<Identity>>;

  gate<
    const Identity extends GateEntryIdentity,
    const References extends readonly AnyWorkflowEntry[],
  >(
    this: void,
    identity: Identity,
    references: References,
  ): WorkflowEntry<Identity["id"], z.output<Identity["result"]>, GateConditional<Identity>>;

  transaction<
    const Identity extends TransactionEntryIdentity,
    const References extends readonly AnyWorkflowEntry[],
  >(
    this: void,
    identity: Identity,
    references: References,
    binds: Readonly<{
      previewBind?: (scope: WorkflowEntryScope<InputSchema, References>) => DryRunBinding | undefined;
      prepareBind: (scope: WorkflowEntryScope<InputSchema, References>) => z.input<Identity["prepare"]["input"]>;
      commitBind: (scope: WorkflowEntryScope<InputSchema, References>) => z.input<Identity["commit"]["input"]>;
    }>,
  ): WorkflowEntry<Identity["id"], TypedTransactionOutcome<Identity["commit"]>, false>;

  parallel<
    const Identity extends ParallelEntryIdentity,
    const Branches extends readonly ParallelBranchDeclaration[],
  >(
    this: void,
    identity: Identity,
    branches: Branches,
  ): WorkflowEntry<Identity["id"], ParallelEntryOutput<Branches>, false>;

  delegate<
    const Identity extends DelegateEntryIdentity,
    const References extends readonly AnyWorkflowEntry[],
  >(
    this: void,
    identity: Identity,
    references: References,
    binds: Readonly<{
      sourceRecordIds?: (scope: WorkflowEntryScope<InputSchema, References>) => readonly (readonly StableRecordId[])[];
      bind: (scope: WorkflowEntryScope<InputSchema, References>) =>
        Identity["cardinality"] extends "one"
          ? z.input<Identity["target"]["input"]>
          : readonly z.input<Identity["target"]["input"]>[];
      deriveChildItemId: (input: z.output<Identity["target"]["input"]>, context: ChildRunIdentityContext) => ItemId;
    }>,
  ): WorkflowEntry<Identity["id"], DelegateEntryOutput<Identity["target"], Identity>, false>;

  result<
    ResultSchema extends z.ZodType,
    const References extends readonly AnyWorkflowEntry[],
  >(
    this: void,
    schema: ResultSchema,
    references: References,
    derive: (scope: WorkflowEntryScope<InputSchema, References>) => z.input<ResultSchema>,
  ): WorkflowResultDeclaration<InputSchema, ResultSchema>;
}

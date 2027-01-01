import type { DryRunBinding, DryRunScope } from "./dry-run.js";
import type { ProtectedInputBinding } from "../write-safety/protected-input.js";
import { z } from "zod";
import type { JsonObject, JsonValue } from "../../rules/validation/canonical-json.js";
import type { AnyCommitTaskContract, AnyPrepareTaskContract, AnyReadTaskContract } from "../task/task-contract.js";
import type { CompletionCheck } from "../task/write-safety.js";
import { NodeIdSchema } from "../../rules/identity/ids.js";
import type { DelegationEdgeId, FailureId, ItemId, NodeId, RunId, StableRecordId, WorkflowId } from "../../rules/identity/ids.js";
import type { RetryPolicy } from "../sessions/session.js";
import type { DelegationPolicy } from "./delegation-policy.js";
import type { NodeCondition } from "./node-condition.js";

export {
  projectTransactionOutcome, childRunOutcomeSchema, DelegationManifestRefSchema,
  type DelegationManifestRef,
} from "./graph-outcomes.js";

export type ProofOf<C extends AnyCommitTaskContract> =
  C["writeSafety"]["completion"] extends CompletionCheck<z.ZodType, infer Proof extends z.ZodType>
    ? z.output<Proof>
    : never;

export interface WorkflowRef<InputSchema extends z.ZodType, ResultSchema extends z.ZodType> {
  readonly id: WorkflowId;
  readonly input: InputSchema;
  readonly result: ResultSchema;
}
export type AnyWorkflowRef = WorkflowRef<z.ZodType, z.ZodType>;

export interface RuntimeScope {
  readonly input: JsonValue;
  readonly dryRun?: DryRunScope;
  readonly protectedInputBindings?: readonly ProtectedInputBinding[];
  readonly outputs: JsonObject;
  readonly references?: readonly string[];
  readonly asserted?: readonly string[];
}

export interface WorkflowGateSource<Target extends AnyWorkflowRef, EventSchema extends z.ZodType> {
  readonly kind: "workflow";
  readonly workflow: Target;
  readonly event: EventSchema;
  readonly correlationKey: string;
  readonly terminal?: readonly string[];
}
export interface ExternalGateSource<EventSchema extends z.ZodType> {
  readonly kind: "external";
  readonly sourceId: string;
  readonly event: EventSchema;
  readonly correlationKey: string;
}

export const GraphNodeKindSchema = z.enum(["task", "transaction", "branch", "parallel", "child-run", "gate"]);
export type GraphNodeKind = z.infer<typeof GraphNodeKindSchema>;
export interface GraphNodeBase {
  readonly kind: GraphNodeKind;
  readonly id: NodeId;
  readonly dependsOn: readonly NodeId[];
}

export interface TaskStepNode<Scope, C extends AnyReadTaskContract> extends GraphNodeBase {
  readonly kind: "task";
  readonly label?: string;
  readonly uses: C;
  readonly bind: (scope: Scope) => z.input<C["input"]>;
  readonly when?: NodeCondition;
  readonly replay: "checkpoint" | "always-rerun";
  readonly dryRun?: "stop-before-publish";
}

export type TypedTransactionOutcome<C extends AnyCommitTaskContract> =
  | Readonly<{
    disposition: "committed";
    proofSource: "normal-output" | "recovery-probe" | "operator-attestation";
    output: z.output<C["output"]>;
    proof: ProofOf<C>;
  }>
  | Readonly<{
    disposition: "already-present";
    proofSource: "durable-intent" | "live-probe";
    output: z.output<C["output"]>;
    proof: ProofOf<C>;
  }>;

export interface TransactionNode<Scope, P extends AnyPrepareTaskContract, C extends AnyCommitTaskContract> extends GraphNodeBase {
  readonly kind: "transaction";
  readonly label?: string;
  readonly prepare: Readonly<{ uses: P; bind: (scope: Scope) => z.input<P["input"]> }>;
  readonly commit: Readonly<{ uses: C; bind: (scope: Scope) => z.input<C["input"]> }>;
  readonly previewBind?: (scope: Scope) => DryRunBinding | undefined;
  readonly leaseScope: "transaction";
  readonly dryRun: "stop-after-prepare" | "unsupported";
  readonly probePolicy: "always" | "retries-and-recovery-only";
  readonly onAbsence?: "stay-parked";
  readonly probeToFenceMaxMs: number;
  readonly retryBeforeFence?: RetryPolicy;
}

export interface BranchNode<Scope, Cases extends Readonly<Record<string, readonly NodeId[]>>> extends GraphNodeBase {
  readonly kind: "branch";
  readonly choose: (scope: Scope) => keyof Cases & string;
  readonly cases: Cases;
}

export const ParallelBranchSpecSchema = z.strictObject({
  id: z.string().min(1),
  nodes: z.array(NodeIdSchema),
});
export type ParallelBranchSpec = z.infer<typeof ParallelBranchSpecSchema>;
export interface ParallelNode extends GraphNodeBase {
  readonly kind: "parallel";
  readonly branches: readonly ParallelBranchSpec[];
  readonly join: "all" | "all-settled";
}

export {
  ChildCancelPolicySchema, ChildFailurePolicySchema, ChildRetryPolicySchema, ChildVisibilitySchema, DelegationPolicySchema,
  type ChildCancelPolicy, type ChildFailurePolicy, type ChildRetryPolicy, type ChildVisibility, type DelegationPolicy,
} from "./delegation-policy.js";

export type ChildRunOutcome<Target extends AnyWorkflowRef> =
  | Readonly<{ state: "done"; runId: RunId; itemId: ItemId; output: z.output<Target["result"]> }>
  | Readonly<{ state: "failed"; runId: RunId; itemId: ItemId; failureId: FailureId }>
  | Readonly<{
    state: "cancelled";
    runId: RunId;
    itemId: ItemId;
    reason: string;
    cancelledBy: "operator" | "parent" | "kernel";
  }>
  | Readonly<{ state: "blocked"; runId: RunId; itemId: ItemId; failureId: FailureId; reason: string }>;

export interface ChildRunIdentityContext {
  readonly canonicalItemId: ItemId;
}

interface ChildRunNodeBase<Scope, Target extends AnyWorkflowRef> extends GraphNodeBase {
  readonly kind: "child-run";
  readonly sourceRecordIds?: (scope: Scope) => readonly (readonly StableRecordId[])[];
  readonly edgeId: DelegationEdgeId;
  readonly target: Target;
  readonly deriveChildItemId: (input: z.output<Target["input"]>, context: ChildRunIdentityContext) => ItemId;
  readonly policy: DelegationPolicy;
}
export type ChildRunNode<Scope, Target extends AnyWorkflowRef> =
  | (ChildRunNodeBase<Scope, Target> & Readonly<{
    cardinality: "one";
    bind: (scope: Scope) => z.input<Target["input"]>;
    await: "terminal";
    join: "one";
  }>)
  | (ChildRunNodeBase<Scope, Target> & Readonly<{
    cardinality: "many";
    bind: (scope: Scope) => readonly z.input<Target["input"]>[];
    await: "terminal";
    join: "all" | "all-settled";
  }>)
  | (ChildRunNodeBase<Scope, Target> & Readonly<{
    cardinality: "one" | "many";
    bind: (scope: Scope) => z.input<Target["input"]> | readonly z.input<Target["input"]>[];
    await: "none";
    join: "none";
  }>);

interface GateNodeBase extends GraphNodeBase {
  readonly kind: "gate";
  readonly label: string;
  readonly statusKey?: string;
}
export interface OperatorGateNode<ResultSchema extends z.ZodType> extends GateNodeBase {
  readonly resolvedBy: "operator";
  readonly when?: NodeCondition;
  readonly result: ResultSchema;
  readonly subscribes?: never;
  readonly resolve?: never;
}
export interface ChildrenGateNode<Source extends WorkflowGateSource<AnyWorkflowRef, z.ZodType>, ResultSchema extends z.ZodType> extends GateNodeBase {
  readonly resolvedBy: "children-terminal";
  readonly subscribes: Source;
  readonly result: ResultSchema;
  readonly resolve: (event: z.output<Source["event"]>) => z.input<ResultSchema>;
}
export interface ExternalGateNode<Source extends ExternalGateSource<z.ZodType>, ResultSchema extends z.ZodType> extends GateNodeBase {
  readonly resolvedBy: "external";
  readonly subscribes: Source;
  readonly result: ResultSchema;
  readonly resolve: (event: z.output<Source["event"]>) => z.input<ResultSchema>;
}
export type AnyGateNode =
  | OperatorGateNode<z.ZodType>
  | ChildrenGateNode<WorkflowGateSource<AnyWorkflowRef, z.ZodType>, z.ZodType>
  | ExternalGateNode<ExternalGateSource<z.ZodType>, z.ZodType>;

export type RuntimeFlowNode =
  | TaskStepNode<RuntimeScope, AnyReadTaskContract>
  | TransactionNode<RuntimeScope, AnyPrepareTaskContract, AnyCommitTaskContract>
  | BranchNode<RuntimeScope, Readonly<Record<string, readonly NodeId[]>>>
  | ParallelNode
  | ChildRunNode<RuntimeScope, AnyWorkflowRef>
  | AnyGateNode;

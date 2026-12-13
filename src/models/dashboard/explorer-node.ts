import { z } from "zod";
import { ContractFieldPathSchema } from "../task/task-contract.js";
import { NodeIdSchema, ScenarioIdSchema, WorkflowIdSchema } from "../../rules/identity/ids.js";
import { NodeConditionSchema } from "../workflow/node-condition.js";
import {
  DelegationJoinSchema, ChildFailurePolicySchema, ChildCancelPolicySchema, ChildVisibilitySchema,
  ChildRetryPolicySchema, DelegationCardinalitySchema,
} from "../workflow/delegation-policy.js";
import { DetailDisplayKindSchema, CoveragePointKindSchema, GateResolverKindSchema } from "../workflow/presentation-vocabulary.js";
import { SourceLinkWireSchema, ExplorerTaskWireSchema } from "./explorer-task.js";

export const ExplorerNodeShapeWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("task"),
    replay: z.enum(["checkpoint", "always-rerun"]),

    condition: NodeConditionSchema.optional(),
    dryRun: z.literal("stop-before-publish").optional(),
  }),
  z.strictObject({
    kind: z.literal("transaction"),
    dryRun: z.enum(["stop-after-prepare", "unsupported"]),
    probePolicy: z.enum(["always", "retries-and-recovery-only"]),
    probeToFenceMaxMs: z.number().int().positive(),
    leaseScope: z.literal("transaction"),
    retryBeforeFence: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("branch"),
    cases: z.array(z.strictObject({
      name: z.string().min(1),
      nodes: z.array(NodeIdSchema),
    })).min(1),
  }),
  z.strictObject({
    kind: z.literal("parallel"),
    join: DelegationJoinSchema.extract(["all", "all-settled"]),
    branches: z.array(z.strictObject({
      id: z.string().min(1),
      nodes: z.array(NodeIdSchema),
    })).min(1),
  }),
  z.strictObject({
    kind: z.literal("child-run"),
    edgeId: z.string().min(1),
    targetWorkflowId: WorkflowIdSchema,
    cardinality: DelegationCardinalitySchema,
    await: z.enum(["terminal", "none"]),
    join: DelegationJoinSchema,
    onChildFailed: ChildFailurePolicySchema,
    cascadeCancel: ChildCancelPolicySchema,
    afterChildRetry: ChildRetryPolicySchema,
    visibility: ChildVisibilitySchema,
  }),
  z.strictObject({
    kind: z.literal("gate"),
    resolvedBy: GateResolverKindSchema,
    condition: NodeConditionSchema.optional(),
    statusKey: z.string().min(1).optional(),
  }),
]);

export const ExplorerProseWireSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("authored"), text: z.string().min(1) }),
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
]);

export const ExplorerNodeWireSchema = z.strictObject({
  id: NodeIdSchema,
  label: z.string().min(1),

  purpose: ExplorerProseWireSchema,
  dependsOn: z.array(NodeIdSchema),
  shape: ExplorerNodeShapeWireSchema,
  tasks: z.array(ExplorerTaskWireSchema),

  details: z.array(z.strictObject({
    key: z.string().min(1),
    label: z.string().min(1),
    fieldPath: ContractFieldPathSchema,
    display: DetailDisplayKindSchema,
  })),

  editableFields: z.array(z.strictObject({
    fieldPath: ContractFieldPathSchema,
    label: z.string().min(1),
  })),

  coveragePoints: z.array(z.strictObject({
    id: z.string().min(1),
    kind: CoveragePointKindSchema,
    detail: z.string().min(1),
  })),
});
export type ExplorerNodeWire = z.infer<typeof ExplorerNodeWireSchema>;

export const ExplorerEdgeWireSchema = z.strictObject({
  from: NodeIdSchema,
  to: NodeIdSchema,
  kind: z.enum(["depends-on", "branch-case", "parallel-branch"]),

  label: z.string().min(1).optional(),
});

export const ExplorerScenarioWireSchema = z.strictObject({
  scenarioId: ScenarioIdSchema,
  source: SourceLinkWireSchema,
});

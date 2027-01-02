import { ApplicationPauseStateSchema } from "./application-lifecycle.js";
import { BasicRunCommandKindSchema } from "../run/lifecycle-command.js";
import { RunPauseSchema } from "../run/record.js";
import { z } from "zod";
import { ActionDescriptorWireSchema } from "./actions.js";
import {
  ActorIdSchema, BrowserSystemIdSchema, FingerprintSchema, IsoInstantSchema, ItemIdSchema,
  PositiveIntSchema, RunIdSchema, TraceIdSchema, WorkflowIdSchema,
} from "../../rules/identity/ids.js";
import { PanelKindSchema, RowRevisionSchema, RunAppVersionSchema, RunDetailSectionSchema } from "./primitives.js";
import { RunPrioritySchema } from "../run/envelope.js";
import { RowShapeSchema } from "../workflow/presentation-vocabulary.js";
import { QueueParentWireSchema, QueueRecordMembersSchema } from "./queue-members.js";
import {
  ResolvedInstanceSchema, QueueStatusSchema, PipelineStepWireSchema, RunFactWireSchema,
  LinkedRunWireSchema, QueueSessionWireSchema, RunWarningsWireSchema, QueueBusinessOutcomeSchema,
  StepInterruptWireSchema, QueueNotStartingWireSchema, TERMINAL_QUEUE_STATUSES,
} from "./queue-fields.js";

export const QueueBaseFields = {
  runId: RunIdSchema,
  itemId: ItemIdSchema,
  workflowId: WorkflowIdSchema,
  logTitle: z.string().min(1).optional(),
  workflowUnavailable: z.literal(true).optional(),
  traceId: TraceIdSchema,
  attempt: z.number().int().positive(),
  parent: QueueParentWireSchema.nullable(),
  actorId: ActorIdSchema.optional(),
  startedBy: z.strictObject({ kind: z.literal("assistant"), readOnly: z.boolean() }).optional(),
  appVersion: RunAppVersionSchema,
  descriptorVersion: PositiveIntSchema,
  descriptorHash: FingerprintSchema,
  configFingerprint: FingerprintSchema,
  resolvedInstances: z.array(ResolvedInstanceSchema),
  dryRun: z.boolean(),
  pause: RunPauseSchema.optional(),
  pauseControl: z.strictObject({ state: z.enum([...ApplicationPauseStateSchema.options, "unavailable"]),
    expectedVersion: PositiveIntSchema, command: BasicRunCommandKindSchema.extract(["pause", "resume"]).optional() }).optional(),
  interrupt: StepInterruptWireSchema.optional(),
  priority: RunPrioritySchema,
  runNumber: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: PositiveIntSchema }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  linkedRuns: z.array(LinkedRunWireSchema),
  facts: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.array(RunFactWireSchema).min(1) }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  startedAt: IsoInstantSchema,
  updatedAt: IsoInstantSchema,
  endedAt: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: IsoInstantSchema }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  gateOpenedAt: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: IsoInstantSchema }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  title: z.string().min(1),
  displayName: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.string().min(1) }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  subtitle: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.string().min(1) }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  status: QueueStatusSchema,
  failedLaunch: z.literal(true).optional(),
  notStarting: QueueNotStartingWireSchema.optional(),
  operatorWait: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), kind: z.literal("duo"), system: BrowserSystemIdSchema, since: IsoInstantSchema }),
    z.strictObject({ state: z.literal("absent") }),
  ]),
  needsSaveAnswer: z.literal(true).optional(),
  cancelledBy: z.enum(["operator", "logout", "stale-queue", "sign-in-hold"]).optional(),
  outcome: QueueBusinessOutcomeSchema.optional(),
  liveMessage: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.string().min(1) }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
  cardLine: z.string().min(1).max(42).regex(/^[^\r\n]*[^.\r\n]$/u).optional(),
  warnings: RunWarningsWireSchema,
  pipeline: z.array(PipelineStepWireSchema),
  childrenReady: z.literal(true).optional(),
  panelKind: PanelKindSchema,
  availableSections: z.array(RunDetailSectionSchema),
  actions: z.array(ActionDescriptorWireSchema),
  rowRevision: RowRevisionSchema,
} as const;

function refineEndedAt(
  surface: { status: z.infer<typeof QueueStatusSchema>; failedLaunch?: true; endedAt: { state: "present" | "absent" } },
  context: z.RefinementCtx,
): void {
  if (surface.failedLaunch && surface.status !== "interrupted") {
    context.addIssue({ code: "custom", path: ["failedLaunch"], message: "only an interrupted run can have a failed launch" });
  }
  if (!TERMINAL_QUEUE_STATUSES.has(surface.status) && surface.endedAt.state === "present") {
    context.addIssue({
      code: "custom",
      path: ["endedAt"],
      message: `a ${surface.status} run has not ended and cannot carry a terminal instant`,
    });
  }
}

function refineGateOpenedAt(surface: {
  status: z.infer<typeof QueueStatusSchema>; gateOpenedAt: { state: "present" | "absent" };
}, context: z.RefinementCtx): void {
  if (surface.status !== "awaiting-approval" && surface.gateOpenedAt.state === "present") {
    context.addIssue({
      code: "custom",
      path: ["gateOpenedAt"],
      message: `a ${surface.status} run is not waiting on a gate and cannot carry a gate instant`,
    });
  }
}

function refineActions(
  surface: {
    actions: readonly { key: string; kind: string; expectedVersion?: number }[];
    rowRevision: number;
  },
  context: z.RefinementCtx,
): void {
  const keys = surface.actions.map(({ key }) => key);
  if (new Set(keys).size !== keys.length) {
    context.addIssue({ code: "custom", path: ["actions"], message: "queue row action keys must be unique" });
  }
  for (const [index, action] of surface.actions.entries()) {
    if (action.kind !== "command") continue;
    if (action.expectedVersion !== surface.rowRevision) {
      context.addIssue({
        code: "custom",
        path: ["actions", index, "expectedVersion"],
        message: `action "${action.key}" targets version ${String(action.expectedVersion)}, but this row is `
          + `at revision ${String(surface.rowRevision)}; a served control's CAS target is the row it rides`,
      });
    }
  }
}

function refineLinkedRuns(
  surface: { runId: string; linkedRuns: readonly { runId: string }[] },
  context: z.RefinementCtx,
): void {
  const linkedIds = surface.linkedRuns.map(({ runId }) => runId);
  if (new Set(linkedIds).size !== linkedIds.length) {
    context.addIssue({ code: "custom", path: ["linkedRuns"], message: "linked run ids must be unique" });
  }
  if (linkedIds.includes(surface.runId)) {
    context.addIssue({ code: "custom", path: ["linkedRuns"], message: "a run cannot be linked to itself" });
  }
}

const baseFields = { ...QueueBaseFields, session: QueueSessionWireSchema };
const regular = z.strictObject({
  ...baseFields,
  surfaceKind: RowShapeSchema.extract(["single", "preview"]),
}).superRefine((surface, context) => {
  refineEndedAt(surface, context);
  refineGateOpenedAt(surface, context);
  refineActions(surface, context);
  refineLinkedRuns(surface, context);
});
const operation = z.strictObject({
  ...baseFields,
  surfaceKind: z.literal("operation"),
  memberRunIds: z.array(RunIdSchema),
  keepGroup: z.literal(true).optional(),
  recordMembers: QueueRecordMembersSchema.optional(),
  memberRollup: z.strictObject({
    total: z.number().int().nonnegative(),
    terminal: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
  memberPreview: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("present"), value: z.string().min(1) }),
    z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
  ]),
}).superRefine((surface, context) => {
  refineEndedAt(surface, context);
  refineGateOpenedAt(surface, context);
  refineActions(surface, context);
  refineLinkedRuns(surface, context);
  if (new Set(surface.memberRunIds).size !== surface.memberRunIds.length) {
    context.addIssue({ code: "custom", path: ["memberRunIds"], message: "operation member ids must be unique" });
  }
  if (surface.memberRollup.total !== surface.memberRunIds.length) {
    context.addIssue({ code: "custom", path: ["memberRollup", "total"], message: "operation rollup total must match member ids" });
  }
  if (surface.memberRollup.terminal > surface.memberRollup.total || surface.memberRollup.failed > surface.memberRollup.terminal) {
    context.addIssue({ code: "custom", path: ["memberRollup"], message: "operation rollup counts are inconsistent" });
  }
});
export const QueueSurfaceWireSchema = z.union([regular, operation]);

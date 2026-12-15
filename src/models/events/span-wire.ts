import { z } from "zod";
import { DiagnosticSafetyVersionSchema } from "../trust/failure.js";
import { RunRecoveryModeSchema, RunPrioritySchema } from "../run/envelope.js";
import { BrowserSystemIdSchema } from "../../rules/identity/ids.js";
import { RuntimeInstanceSchema } from "../config/instance.js";
import { TerminalNotRunReasonSchema, RequeueCauseSchema, SpanOutcomeWireSchema } from "../run/lifecycle-vocabulary.js";
import { RowShapeSchema } from "../workflow/presentation-vocabulary.js";
import {
  WorkerExecutionSpanKindSchema, TransactionSubjectMatchSchema, UuidSchema, SlugSchema, Hex64Schema,
  IsoInstantSchema, PositiveIntSchema, NonnegativeIntSchema, SpanTaskIdSchema, RunSpanFields, WorkerSpanFields,
  ObservedDataPointWireSchema,
} from "./span-fields.js";

export {
  RunActionKindSchema, WorkerExecutionSpanKindSchema, TransactionSubjectMatchSchema, SpanTaskIdSchema,
  SpanFieldPathSchema, type SpanOutcomeWire, SpanDataClassificationSchema, ObservedDataPointWireSchema,
  type ObservedDataPointWire,
} from "./span-fields.js";
export * from "./note-wire.js";

const AuthorityReconstructionRepairSchema = z.strictObject({
  kind: z.literal("authority-reconstruction"),
  repairedAt: IsoInstantSchema,
  sourceAuthorityGeneration: NonnegativeIntSchema,
  sourceAuthorityFingerprint: Hex64Schema,
  priorStreamBytes: NonnegativeIntSchema,
  priorStreamSha256: Hex64Schema,
});

const RunQueuedSchema = z.strictObject({
  t: z.literal("run.queued"),
  kind: z.literal("run"),
  ...RunSpanFields,
  itemId: UuidSchema,
  parentRunId: UuidSchema.optional(),
  shape: RowShapeSchema,
  priority: RunPrioritySchema,
  dryRun: z.boolean(),
  omittedSteps: z.array(SlugSchema).min(1).optional(),
  retryOf: UuidSchema.optional(),
  recovery: RunRecoveryModeSchema.optional(),
  actorId: SlugSchema,
  title: z.string().min(1),
  subtitle: z.string().min(1).optional(),
  descriptorVersion: PositiveIntSchema,
  contractFingerprint: Hex64Schema,
  resolvedInstance: z.partialRecord(BrowserSystemIdSchema, RuntimeInstanceSchema),
  configFingerprint: Hex64Schema,
  configSnapshotId: UuidSchema,
  repair: z.discriminatedUnion("kind", [AuthorityReconstructionRepairSchema, z.strictObject({
    kind: z.literal("timeline-authority-reconstruction"),
    repairedAt: IsoInstantSchema,
    sourceAuthorityGeneration: NonnegativeIntSchema,
    sourceAuthorityFingerprint: Hex64Schema,
    priorCursor: NonnegativeIntSchema,
  })]).optional(),
});

const RunClaimedSchema = z.strictObject({
  t: z.literal("run.claimed"),
  claimGeneration: z.number().int().positive().optional(),
  ...RunSpanFields,
  workerId: SlugSchema,
});

const RunRequeuedSchema = z.strictObject({
  t: z.literal("run.requeued"),
  ...RunSpanFields,
  cause: RequeueCauseSchema,
  nextAttempt: PositiveIntSchema,
});

const TaskSpanStartedSchema = z.strictObject({
  t: z.literal("span.started"),
  kind: z.literal("task"),
  ...RunSpanFields,
  name: z.string().min(1),
  system: BrowserSystemIdSchema.optional(),
});

const WorkerSpanStartedSchema = z.strictObject({
  t: z.literal("span.started"),
  kind: WorkerExecutionSpanKindSchema,
  ...WorkerSpanFields,
  name: z.string().min(1),
  system: BrowserSystemIdSchema.optional(),
});

const GateOpenedSchema = z.strictObject({
  t: z.literal("gate.opened"),
  ...RunSpanFields,
  gate: SlugSchema,
});

const TransactionPreviewedSchema = z.strictObject({
  t: z.literal("transaction.previewed"),
  ...RunSpanFields,
  node: SlugSchema,
  subject: TransactionSubjectMatchSchema,
  externalCommit: z.literal("none"),
});

const TransactionFencedSchema = z.strictObject({
  t: z.literal("transaction.fenced"),
  ...RunSpanFields,
  node: SlugSchema,
  taskId: SpanTaskIdSchema,
});
const DataObservedSchema = z.strictObject({
  t: z.literal("data.observed"),
  ...RunSpanFields,
  nodeId: SlugSchema,
  taskId: SpanTaskIdSchema,
  observedAt: IsoInstantSchema,
  points: z.array(ObservedDataPointWireSchema).min(1),
});

const GateResolvedSchema = z.strictObject({
  t: z.literal("gate.resolved"),
  ...RunSpanFields,
  gate: SlugSchema,
  resolutionKey: SlugSchema,
  resultHash: Hex64Schema,
});

const TaskSpanEndedSchema = z.strictObject({
  t: z.literal("span.ended"),
  kind: z.literal("task"),
  ...RunSpanFields,
  outcome: SpanOutcomeWireSchema,
  failureId: UuidSchema.optional(),
  errorSummary: z.string().min(1).optional(),
  diagnosticSafetyVersion: DiagnosticSafetyVersionSchema.optional(),
  notRunReason: TerminalNotRunReasonSchema.optional(),
}).superRefine((event, context) => {
  if (event.outcome !== "skipped" && event.notRunReason !== undefined) {
    context.addIssue({
      code: "custom",
      path: ["notRunReason"],
      message: `a ${event.outcome} task span cannot carry a not-run reason`,
    });
  }
});

const RunSpanEndedSchema = z.strictObject({
  t: z.literal("span.ended"),
  workerId: SlugSchema.optional(),
  claimGeneration: z.number().int().positive().optional(),
  kind: z.literal("run"),
  ...RunSpanFields,
  outcome: SpanOutcomeWireSchema,
  failureId: UuidSchema.optional(),
});

const WorkerSpanEndedSchema = z.strictObject({
  t: z.literal("span.ended"),
  kind: WorkerExecutionSpanKindSchema,
  ...WorkerSpanFields,
  outcome: SpanOutcomeWireSchema,
  errorSummary: z.string().min(1).optional(),
  diagnosticSafetyVersion: DiagnosticSafetyVersionSchema.optional(),
});

export const SpanEventWireSchema = z.union([
  RunQueuedSchema,
  RunClaimedSchema,
  RunRequeuedSchema,
  TaskSpanStartedSchema,
  WorkerSpanStartedSchema,
  GateOpenedSchema,
  GateResolvedSchema,
  TransactionPreviewedSchema,
  TransactionFencedSchema,
  DataObservedSchema,
  TaskSpanEndedSchema,
  RunSpanEndedSchema,
  WorkerSpanEndedSchema,
]);
export type SpanEventWire = z.infer<typeof SpanEventWireSchema>;
export type RunQueuedWire = z.infer<typeof RunQueuedSchema>;

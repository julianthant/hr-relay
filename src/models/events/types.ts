import {
  OperationChildResultIdentitySchema, OperationChildResultReferenceSchema, OperationInputLineageSchema,
  SnapshotWorkflowValueReferenceSchema, DeclaredActionReasonSchema,
  ActionProtectionRefusalReasonSchema, DeclaredActionStateSchema, ActionProducerInputStateSchema,
  ObservedDataDirectionSchema,
} from "../workflow/operation-action-identity.js";
import { z } from "zod";
import { DataObservationOriginsSchema } from "./data-observation-origin.js";
import { ConfirmedActionEventSchema } from "./confirmed-action.js";
import { DiagnosticSafetyVersionSchema } from "../trust/failure.js";
import { DataClassificationSchema, refineLocalEvidenceTransformPair } from "../../rules/redaction/redaction-policy.js";
import { RunRecoveryModeSchema, RunPrioritySchema } from "../run/envelope.js";
import { ProtectedInputBindingSchema, PublicProtectedInputMarkerSchema } from "../write-safety/protected-input.js";
import { BrowserSystemIdSchema } from "../../rules/identity/ids.js";
import { RuntimeInstanceSchema } from "../config/instance.js";
import { TerminalNotRunReasonSchema, RequeueCauseSchema, SpanOutcomeWireSchema } from "../run/lifecycle-vocabulary.js";
import { RowShapeSchema } from "../workflow/presentation-vocabulary.js";

export const RunActionKindSchema = z.enum(["opened", "clicked", "typed", "selected", "checked", "set", "cleared", "pressed", "read", "computed", "verified", "branched", "joined", "gated", "delegated", "session", "screenshot"]);
export const WorkerExecutionSpanKindSchema = z.enum(["worker", "browser"]);
export const TransactionSubjectMatchSchema = z.enum(["match", "mismatch", "unscoped", "not-observed"]);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const TRACE_PATTERN = /^[a-z0-9]{2,4}-(?:[01][0-9]|2[0-3])[0-5][0-9][0-5][0-9]-[0-9a-f]{4}$/;
const TASK_ID_PATTERN = /^(?:(?:ucpath|crm|onbase|kuali|servicenow|i9|new-kronos|old-kronos|sharepoint|extraction|normalization|ocr|roster|workbooks)|workflow:[a-z0-9]+(?:-[a-z0-9]+)*)\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FIELD_PATH_PATTERN = /^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)*$/;

const UuidSchema = z.string().regex(UUID_PATTERN, "must be a UUID");
const SlugSchema = z.string().regex(SLUG_PATTERN, "must be kebab-case");
const Hex64Schema = z.string().regex(HEX64_PATTERN, "must be SHA-256 hex");
const IsoInstantSchema = z.iso.datetime({ offset: true });
const PositiveIntSchema = z.number().int().positive();
const NonnegativeIntSchema = z.number().int().nonnegative();
const SpanPathSchema = z.string().min(1);
export const SpanTaskIdSchema = z.string().regex(TASK_ID_PATTERN, "must be <registered-store>/<kebab-case-operation>");
export const SpanFieldPathSchema = z.string().regex(FIELD_PATH_PATTERN, "must be a dot-delimited camelCase object path");

const JsonValueWireSchema: z.ZodType<unknown> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number().finite(), z.string(),
  z.array(JsonValueWireSchema),
  z.record(z.string(), JsonValueWireSchema),
]));

export type SpanOutcomeWire = z.infer<typeof SpanOutcomeWireSchema>;

const BaseFields = { ts: IsoInstantSchema, workflow: SlugSchema, pid: PositiveIntSchema } as const;

const RunSpanIdentityFields = {
  runId: UuidSchema,
  attempt: PositiveIntSchema,
  traceId: z.string().regex(TRACE_PATTERN, "trace id must be <code>-<HHMMSS>-<runId4>"),
  spanPath: SpanPathSchema,
  parentSpanPath: SpanPathSchema.optional(),
} as const;

const RunSpanFields = { ...BaseFields, ...RunSpanIdentityFields } as const;

const WorkerSpanIdentityFields = {
  workerId: SlugSchema,
  spanPath: SpanPathSchema,
  parentSpanPath: SpanPathSchema.optional(),
} as const;

const WorkerSpanFields = { ...BaseFields, ...WorkerSpanIdentityFields } as const;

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

export const SpanDataClassificationSchema = DataClassificationSchema;
const TransformedSpanFields = {
  key: z.string(),
  state: z.literal("transformed"),
  classification: SpanDataClassificationSchema,
} as const;
const RedactedSpanValueSchema = z.discriminatedUnion("transform", [
  z.strictObject({
    key: z.string(),
    state: z.literal("redacted"),
    classification: SpanDataClassificationSchema,
    transform: z.literal("drop"),
    rawValue: JsonValueWireSchema.optional(),
  }),
  z.strictObject({
    ...TransformedSpanFields,
    transform: z.literal("last4"),
    value: z.string().max(4, "must contain at most four characters"),
    rawValue: JsonValueWireSchema.optional(),
  }),
  z.strictObject({
    ...TransformedSpanFields,
    transform: z.literal("digest"),
    value: Hex64Schema,
    rawValue: JsonValueWireSchema.optional(),
  }),
  z.strictObject({
    ...TransformedSpanFields,
    transform: z.literal("basename"),
    value: z.string(),
    rawValue: JsonValueWireSchema.optional(),
  }),
  z.strictObject({
    ...TransformedSpanFields,
    transform: z.literal("count"),
    value: z.number().int().nonnegative(),
    rawValue: JsonValueWireSchema.optional(),
  }),
  z.strictObject({
    key: z.string(),
    state: z.literal("allowed"),
    classification: SpanDataClassificationSchema,
    transform: z.literal("allow"),
    value: JsonValueWireSchema,
    rawValue: JsonValueWireSchema.optional(),
  }),
]).superRefine(refineLocalEvidenceTransformPair);

export const ObservedDataPointWireSchema = z.strictObject({
  direction: ObservedDataDirectionSchema,
  field: SpanFieldPathSchema,
  values: z.array(RedactedSpanValueSchema).min(1),
  origins: DataObservationOriginsSchema.optional(),
});
export type ObservedDataPointWire = z.infer<typeof ObservedDataPointWireSchema>;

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

export const NoteLevelSchema = z.enum(["step", "success", "error", "waiting", "warn", "debug"]);

export const NoteFieldWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({ key: z.string().min(1), kind: z.literal("text"), value: z.string() }),
  z.strictObject({ key: z.string().min(1), kind: z.literal("count"), value: z.number().int().nonnegative() }),
  z.strictObject({ key: z.string().min(1), kind: z.literal("digest"), value: Hex64Schema }),
  z.strictObject({ key: z.string().min(1), kind: z.literal("last4"), value: z.string().max(4) }),
  z.strictObject({ key: z.string().min(1), kind: z.literal("basename"), value: z.string() }),
]);
export type NoteFieldWire = z.infer<typeof NoteFieldWireSchema>;

const DeclaredActionIdentityWireSchema = z.strictObject({
  runId: UuidSchema,
  definitionFingerprint: Hex64Schema,
  nodeId: SlugSchema,
  taskId: SpanTaskIdSchema,
  childInvocation: z.strictObject({ parentRunId: UuidSchema, edgeId: SlugSchema }).optional(),
  attempt: PositiveIntSchema,
  claimGeneration: PositiveIntSchema,
  taskAttempt: PositiveIntSchema,
  invocationId: SlugSchema,
  occurrencePath: z.array(SlugSchema).min(1),
  logicalActionId: SlugSchema,
  occurrence: PositiveIntSchema,
  logicalSessionId: SlugSchema,
  physicalSessionId: UuidSchema.optional(),
  state: DeclaredActionStateSchema.optional(),
  confirmation: z.strictObject({ verificationActionId: SlugSchema, verificationOccurrence: PositiveIntSchema, verifiedAt: IsoInstantSchema }).optional(),
  reason: DeclaredActionReasonSchema.optional(),
}).superRefine((identity, context) => {
  if ((identity.state === "confirmed") !== (identity.confirmation !== undefined)) context.addIssue({ code: "custom", path: ["confirmation"], message: "confirmed action requires exact verification evidence" });
});

const ActionValueProducerWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("run-input"), path: SpanFieldPathSchema }),
  z.strictObject({ kind: z.literal("configuration"), key: z.string().regex(/^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)+$/u), schemaHash: Hex64Schema }),
  z.strictObject({ kind: z.literal("constant"), valueDigest: Hex64Schema }),
  z.strictObject({ kind: z.literal("task-output"), entryId: SlugSchema, path: SpanFieldPathSchema, source: DeclaredActionIdentityWireSchema.optional() }),
  z.strictObject({ kind: z.literal("transformation"), transformId: SlugSchema, path: SpanFieldPathSchema,
    inputs: z.array(z.strictObject({ inputId: SlugSchema, source: SnapshotWorkflowValueReferenceSchema, childResults: z.array(OperationChildResultReferenceSchema).max(256).optional(), identities: z.array(DeclaredActionIdentityWireSchema),
      state: ActionProducerInputStateSchema, reason: z.literal("exact-input-occurrence-not-retained").optional() }).superRefine((input, context) => {
      if (input.state === "unavailable" ? input.identities.length !== 0 || input.reason === undefined
        : input.reason !== undefined || (input.state === "retained" ? input.identities.length === 0 : input.identities.length !== 0)) context.addIssue({ code: "custom", message: "transformation input lineage contradicts its state" });
    })).optional() }),
  z.strictObject({ kind: z.literal("child-output"), entryId: SlugSchema, path: SpanFieldPathSchema, source: DeclaredActionIdentityWireSchema.optional(), result: OperationChildResultIdentitySchema.optional(), inputs: z.array(OperationInputLineageSchema).optional() }),
]);

const ProtectedActionBindingWireSchema = z.union([ProtectedInputBindingSchema, PublicProtectedInputMarkerSchema]);

const DeclaredActionOccurrenceWireSchema = DeclaredActionIdentityWireSchema.safeExtend({
  value: z.strictObject({
    slot: SlugSchema,
    fieldPath: SpanFieldPathSchema,
    producer: ActionValueProducerWireSchema,
    consumed: z.discriminatedUnion("state", [
      z.strictObject({ state: z.literal("withheld"), reason: ActionProtectionRefusalReasonSchema }),
      z.strictObject({ state: z.literal("observed"), value: JsonValueWireSchema }),
      z.strictObject({ state: z.literal("redacted"), binding: ProtectedActionBindingWireSchema }),
    ]),
  }).optional(),
});

const NoteBodyFields = {
  ...BaseFields,
  diagnosticSafetyVersion: DiagnosticSafetyVersionSchema.optional(),
  level: NoteLevelSchema,
  message: z.string().min(1),
  fields: z.array(NoteFieldWireSchema).optional(),
  confirmedAction: ConfirmedActionEventSchema.optional(),
  action: z.strictObject({
    kind: RunActionKindSchema,
    targetId: z.string().regex(/^[a-z][a-z0-9._/-]{2,119}$/iu),
    physicalSessionId: UuidSchema.optional(),
    value: z.union([z.string(), z.boolean()]).optional(),
    operation: DeclaredActionOccurrenceWireSchema.optional(),
  }).optional(),
} as const;

export const NoteWireSchema = z.union([
  z.strictObject({ ...NoteBodyFields, ...RunSpanIdentityFields, recoveryActivityId: UuidSchema.optional() }),
  z.strictObject({ ...NoteBodyFields, ...WorkerSpanIdentityFields }),
]).superRefine((note, context) => {
  const confirmed = note.confirmedAction;
  if (confirmed === undefined) return;
  if (!("runId" in note) || note.runId !== confirmed.action.runId
    || note.traceId !== confirmed.traceId || note.attempt !== confirmed.action.attempt
    || note.workflow.length === 0 || note.ts !== confirmed.recordedAt) {
    context.addIssue({ code: "custom", path: ["confirmedAction"], message: "confirmed action note owner or recorded instant mismatch" });
  }
});
export type NoteWire = z.infer<typeof NoteWireSchema>;

export function projectNoteForOperator(noteInput: unknown, _protectedInput?: boolean): NoteWire {
  return NoteWireSchema.parse(noteInput);
}

export function browserActionMessage(action: { readonly kind: string; readonly targetId: string; readonly value?: string | boolean; readonly operation?: { readonly state?: string; readonly reason?: string } }): string {
  const target = action.targetId.replaceAll(/[._/-]+/gu, " ").replaceAll(/\s+/gu, " ").trim();
  if (action.operation?.state === "started") return `Started ${action.kind} ${target}`;
  if (action.operation?.state === "failed") return `Callback failed during ${action.kind} ${target}`;
  if (action.operation?.state === "not-run") return `Did not run ${action.kind} ${target}: ${action.operation.reason}`;
  const verb = action.kind === "typed" ? "Typed" : action.kind === "selected" ? "Selected"
    : action.kind === "checked" ? "Checked" : action.kind === "set" ? "Set" : action.kind === "cleared" ? "Cleared"
      : action.kind === "pressed" ? "Pressed key in"
      : action.kind === "screenshot" ? "Screenshot" : action.kind === "opened" ? "Opened" : action.kind === "read" ? "Read" : action.kind === "computed" ? "Computed" : action.kind === "verified" ? "Verified" : action.kind === "branched" ? "Selected branch" : action.kind === "joined" ? "Joined" : action.kind === "gated" ? "Resolved gate" : action.kind === "delegated" ? "Delegated" : action.kind === "session" ? "Session lifecycle" : "Clicked";
  if (action.value === undefined) {
    if (action.kind === "typed") return `Typed into ${target}`;
    if (action.kind === "selected") return `Selected in ${target}`;
    return `${verb} ${target}`;
  }
  if (action.kind === "typed") return `Typed ${JSON.stringify(action.value)} into ${target}`;
  if (action.kind === "selected") return `Selected ${JSON.stringify(action.value)} in ${target}`;
  if (action.kind === "set") return `Set ${target} to ${JSON.stringify(action.value)}`;
  return `${verb} ${target}: ${JSON.stringify(action.value)}`;
}

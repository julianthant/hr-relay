import {
  OperationChildResultIdentitySchema, OperationChildResultReferenceSchema, OperationInputLineageSchema,
  SnapshotWorkflowValueReferenceSchema, DeclaredActionReasonSchema, ActionProtectionRefusalReasonSchema,
  DeclaredActionStateSchema, ActionProducerInputStateSchema,
} from "../workflow/operation-action-identity.js";
import { z } from "zod";
import { ConfirmedActionEventSchema } from "./confirmed-action.js";
import { DiagnosticSafetyVersionSchema } from "../trust/failure.js";
import { ProtectedInputBindingSchema, PublicProtectedInputMarkerSchema } from "../write-safety/protected-input.js";
import {
  RunActionKindSchema, UuidSchema, SlugSchema, Hex64Schema, IsoInstantSchema, PositiveIntSchema, SpanTaskIdSchema,
  SpanFieldPathSchema, JsonValueWireSchema, BaseFields, RunSpanIdentityFields, WorkerSpanIdentityFields,
} from "./span-fields.js";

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

const actionVerbs = new Map([
  ["typed", "Typed"],
  ["selected", "Selected"],
  ["checked", "Checked"],
  ["set", "Set"],
  ["cleared", "Cleared"],
  ["pressed", "Pressed key in"],
  ["screenshot", "Screenshot"],
  ["opened", "Opened"],
  ["read", "Read"],
  ["computed", "Computed"],
  ["verified", "Verified"],
  ["branched", "Selected branch"],
  ["joined", "Joined"],
  ["gated", "Resolved gate"],
  ["delegated", "Delegated"],
  ["session", "Session lifecycle"],
]);

export function browserActionMessage(action: { readonly kind: string; readonly targetId: string; readonly value?: string | boolean; readonly operation?: { readonly state?: string; readonly reason?: string } }): string {
  const target = action.targetId.replaceAll(/[._/-]+/gu, " ").replaceAll(/\s+/gu, " ").trim();
  if (action.operation?.state === "started") return `Started ${action.kind} ${target}`;
  if (action.operation?.state === "failed") return `Callback failed during ${action.kind} ${target}`;
  if (action.operation?.state === "not-run") return `Did not run ${action.kind} ${target}: ${action.operation.reason}`;
  const verb = actionVerbs.get(action.kind) ?? "Clicked";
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

import { z } from "zod";
import { AssistantCommandAttributionSchema } from "../../../rules/commands/commands.js";
import { FingerprintSchema, IsoInstantSchema, LocalDateSchema, PositiveIntSchema, RunIdSchema } from "../../../rules/identity/ids.js";
import { ErrorCatalogCodeSchema } from "../../failures/error-catalog.js";
import { ActionDescriptorWireSchema } from "../actions.js";
import { AssistantTurnUsageSchema } from "../assistant-usage.js";
import { RowRevisionSchema, RunDetailSectionSchema } from "../primitives.js";
import { QueueStatusSchema, TERMINAL_QUEUE_STATUSES } from "../projection.js";
import { CrossDateSearchQuerySchema } from "../search.js";
import { WorkbookCellChangeSchema, WorkbookIdSchema, WorkbookRevisionSchema } from "../workbooks.js";
import { AssistantAcceptedTurnSchema } from "./edits.js";
import { ReplyLabelSchema } from "./vocabulary.js";

export const ReplyTextSchema = z.string().min(1).max(8000);

const WorkbookCellLocationSchema = WorkbookCellChangeSchema.pick({ sheetId: true, rowId: true, fieldId: true });
const PersonRunIdentitySchema = z.strictObject({ runId: RunIdSchema, inputSchemaHash: FingerprintSchema, inputFingerprint: FingerprintSchema });
export const AssistantDataPageSchema = z.enum(["spreadsheets", "explorer", "analytics"]);
export const AssistantQueueFilterSchema = z.union([QueueStatusSchema, z.enum(["all", "needsYou"])]);
export const AssistantRunDataTargetSchema = z.strictObject({ kind: z.literal("run"), runId: RunIdSchema, day: LocalDateSchema, section: RunDetailSectionSchema });
export const AssistantDataTargetSchema = z.discriminatedUnion("kind", [
  AssistantRunDataTargetSchema,
  z.strictObject({ kind: z.literal("person"), identityRef: PersonRunIdentitySchema }),
  z.strictObject({ kind: z.literal("queue"), query: CrossDateSearchQuerySchema.pick({ q: true, scope: true, facets: true }), filter: AssistantQueueFilterSchema.optional() }),
  z.strictObject({ kind: z.literal("workbook"), libraryId: WorkbookIdSchema.max(200) }),
  z.strictObject({ kind: z.literal("day"), day: LocalDateSchema }),
  z.strictObject({ kind: z.literal("page"), page: AssistantDataPageSchema }),
]).refine(target => !/\[\[[A-Za-z][0-9]+\.g[0-9]+\]\]/u.test(JSON.stringify(target)), "reply-target-must-be-stable");
export type AssistantDataTarget = z.infer<typeof AssistantDataTargetSchema>;
export const AssistantRunWatchStateSchema = z.enum(["needs-you", "finished", "failed"]);
export const AssistantRunWatchEventSchema = z.strictObject({
  id: z.uuid(), conversationId: z.uuid(), at: IsoInstantSchema, state: AssistantRunWatchStateSchema,
  title: z.string().min(1).max(160), target: AssistantRunDataTargetSchema,
});
export type AssistantRunWatchEvent = z.infer<typeof AssistantRunWatchEventSchema>;
export function assistantRunWatchPart(event: AssistantRunWatchEvent): AssistantReplyPart {
  return { kind: "text", runs: [{ kind: "plain", text: `${event.title}. ` }, { kind: "link", label: "View run", target: event.target }] };
}
export const AssistantActivityWireSchema = z.strictObject({
  day: z.iso.date(),
  rows: z.array(z.strictObject({ id: z.uuid(), label: z.string().min(1).max(160), at: z.iso.datetime(), target: AssistantDataTargetSchema.optional() })),
});
export type AssistantActivityWire = z.infer<typeof AssistantActivityWireSchema>;
export const AssistantValueSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("operator"), profileId: z.uuid(), conversationId: z.uuid(), messageId: z.uuid(), at: IsoInstantSchema, valueFingerprint: FingerprintSchema }),
  z.strictObject({ kind: z.literal("attachment"), attachmentId: z.uuid(), sha256: FingerprintSchema, page: PositiveIntSchema, valueFingerprint: FingerprintSchema }),
  WorkbookCellLocationSchema.extend({ kind: z.literal("workbook"), libraryId: WorkbookIdSchema, revision: WorkbookRevisionSchema, valueFingerprint: FingerprintSchema }),
  PersonRunIdentitySchema.extend({ kind: z.literal("run-input"), fieldPath: z.array(z.string().min(1).max(128)).min(1).max(16), valueFingerprint: FingerprintSchema }),
]);
export type AssistantValueSource = z.infer<typeof AssistantValueSourceSchema>;
export const AssistantInlineSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("plain"), text: ReplyTextSchema }),
  z.strictObject({ kind: z.literal("bold"), text: ReplyTextSchema }),
  z.strictObject({ kind: z.literal("value"), value: ReplyTextSchema, previous: ReplyTextSchema.optional(), source: AssistantValueSourceSchema.optional() }),
  z.strictObject({ kind: z.literal("failure"), code: ErrorCatalogCodeSchema, text: z.literal("Failed") }),
  z.strictObject({ kind: z.literal("link"), label: ReplyLabelSchema, target: AssistantDataTargetSchema }),
]);
export type AssistantInline = z.infer<typeof AssistantInlineSchema>;

export const AssistantSessionPartSchema = z.strictObject({ kind: z.literal("session"), runId: RunIdSchema, label: ReplyLabelSchema, meta: z.string().min(1).max(500) });
export const AssistantPlanStepStateSchema = z.enum(["pending", "running", "done", "failed", "skipped", "waiting-for-yes"]);
export type AssistantPlanStepState = z.infer<typeof AssistantPlanStepStateSchema>;
export const AssistantReplyPartSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("plan"), steps: z.array(z.strictObject({ runs: z.array(AssistantInlineSchema).min(1).max(50), state: AssistantPlanStepStateSchema })).min(1).max(12) }),
  z.strictObject({ kind: z.literal("text"), runs: z.array(AssistantInlineSchema).min(1).max(500), editId: z.uuid().optional() }),
  z.strictObject({ kind: z.literal("bullets"), items: z.array(z.array(AssistantInlineSchema).min(1).max(500)).min(1).max(20),
    report: z.enum(["separations-cross-check", "worksheet-check"]).optional(), start: z.number().int().nonnegative().optional() }),
  AssistantSessionPartSchema,
  z.strictObject({ kind: z.literal("answered"), attribution: AssistantCommandAttributionSchema, at: IsoInstantSchema }),
]);
export type AssistantReplyPart = z.infer<typeof AssistantReplyPartSchema>;

function inlineDisplayUnits(run: AssistantInline): number {
  if (run.kind === "link") return run.label.length;
  if (run.kind === "value") return run.value.length + (run.previous?.length ?? 0);
  return run.text.length;
}

export function assistantReplyDisplayUnits(parts: readonly AssistantReplyPart[]): number {
  let display = 0;
  for (const part of parts) {
    if (part.kind === "session") display += part.label.length + part.meta.length;
    if (part.kind === "text" || part.kind === "bullets" || part.kind === "plan") for (const run of part.kind === "text" ? part.runs : part.kind === "plan" ? part.steps.flatMap(step => step.runs) : part.items.flat())
      display += inlineDisplayUnits(run);
  }
  return display;
}
const crossCheckReport = (parts: readonly AssistantReplyPart[]) => parts.some(part => part.kind === "bullets" && part.report !== undefined);
export const replyByteLimit = (parts: readonly AssistantReplyPart[]) => crossCheckReport(parts) ? 240_000 : 80_000;
export const AssistantReplyPartsSchema = z.array(AssistantReplyPartSchema).min(1).max(40).superRefine((parts, context) => {
  if (assistantReplyDisplayUnits(parts) > (crossCheckReport(parts) ? 100_000 : 8000)
    || new TextEncoder().encode(JSON.stringify(parts)).byteLength > replyByteLimit(parts)) context.addIssue({ code: "custom", message: "assistant-reply-budget-exceeded" });
});
export const AssistantReplySchema = z.strictObject({ parts: AssistantReplyPartsSchema, acceptedTurn: AssistantAcceptedTurnSchema, usage: AssistantTurnUsageSchema,
  navigation: AssistantDataTargetSchema.optional() }).refine(reply => new TextEncoder().encode(JSON.stringify(reply)).byteLength <= replyByteLimit(reply.parts), "assistant-reply-budget-exceeded");
const AssistantStopDescriptorSchema = ActionDescriptorWireSchema.transform((action, context) => {
  if (action.kind === "command" && action.command === "cancel") return { ...action, command: "cancel" as const };
  context.addIssue({ code: "custom", message: "assistant-session-requires-cancel-descriptor" });
  return z.NEVER;
});
export const AssistantSessionViewSchema = AssistantSessionPartSchema.omit({ kind: true }).extend({ rowRevision: RowRevisionSchema, state: QueueStatusSchema,
  stop: z.strictObject({ runId: RunIdSchema, descriptor: AssistantStopDescriptorSchema }).nullable(),
}).refine(view => view.stop === null || !TERMINAL_QUEUE_STATUSES.has(view.state) && view.state !== "cancelling"
  && view.stop.runId === view.runId && view.stop.descriptor.kind === "command" && view.stop.descriptor.expectedVersion === view.rowRevision);
export type AssistantSessionView = z.infer<typeof AssistantSessionViewSchema>;

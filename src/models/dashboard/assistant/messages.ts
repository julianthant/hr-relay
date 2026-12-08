import { z } from "zod";
import { AssistantCommandAttributionSchema } from "../../../rules/commands/commands.js";
import { FingerprintSchema, IsoInstantSchema, LocalDateSchema, PositiveIntSchema, RunIdSchema } from "../../../rules/identity/ids.js";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { AssistantModelSlugSchema } from "../../config/assistant-model-preference.js";
import { ErrorCatalogCodeSchema } from "../../failures/error-catalog.js";
import { ActionDescriptorWireSchema } from "../actions.js";
import { AssistantCallUsageSchema, AssistantTurnUsageSchema } from "../assistant-usage.js";
import { AssistantMessageRoleSchema, RowRevisionSchema, RunDetailSectionSchema } from "../primitives.js";
import { QueueStatusSchema, TERMINAL_QUEUE_STATUSES } from "../projection.js";
import { CrossDateSearchQuerySchema } from "../search.js";
import { WorkbookCellChangeSchema, WorkbookIdSchema, WorkbookRevisionSchema } from "../workbooks.js";
import { ASSISTANT_ATTACHMENTS_PER_SEND, AssistantUserContentPartSchema } from "./attachments.js";
import { AssistantAcceptedTurnSchema, AssistantDeliverySchema, AssistantMessageKindSchema, AssistantRequestSchema, AssistantStoredMessageSchema, AssistantTurnQueueSchema } from "./edits.js";
import { ASSISTANT_START_ROWS_MAX } from "./proposals.js";
import { DisplayText, FailureCode, ReplyLabelSchema } from "./shared.js";

const FunctionNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u);

const AssistantFunctionCallSchema = z.strictObject({ type: z.literal("function_call"), id: z.string().min(1).max(256).optional(),
  call_id: z.string().min(1).max(256), namespace: FunctionNameSchema, name: FunctionNameSchema,
  arguments: z.string().max(32_000), status: z.literal("completed").optional(), async: z.literal(false).optional(),
  caller: z.strictObject({ type: z.literal("direct") }).nullish(),
});
const AssistantMessageSchema = z.object({ type: z.literal("message"), id: z.string().min(1).max(256).optional(), role: z.literal("assistant"),
  status: z.literal("completed"), content: z.array(z.object({ type: z.literal("output_text"), text: z.string().min(1).max(8000) }).passthrough()).min(1).max(8),
}).passthrough();
export const AssistantResponseItemSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("reasoning"), id: z.string().min(1).max(256), status: z.literal("completed").optional(),
    summary: z.array(z.object({ type: z.literal("summary_text"), text: z.string().max(32_000) }).passthrough()).max(32),
  }).passthrough(), AssistantMessageSchema, AssistantFunctionCallSchema,
]);
const AssistantFunctionOutputSchema = z.strictObject({ type: z.literal("function_call_output"), call_id: z.string().min(1).max(256), namespace: FunctionNameSchema, name: FunctionNameSchema,
  caller: z.strictObject({ type: z.literal("direct") }).nullish(), output: z.string().max(32_000) });

export const AssistantInputItemSchema = z.union([
  z.strictObject({ role: z.enum(["user", "developer"]), content: z.string().min(1).max(80_000) }),
  z.strictObject({ role: z.literal("user"), content: z.array(AssistantUserContentPartSchema).min(2).max(1 + ASSISTANT_ATTACHMENTS_PER_SEND * 2) }),
  AssistantResponseItemSchema, AssistantFunctionOutputSchema,
]);
export type AssistantInputItem = z.infer<typeof AssistantInputItemSchema>;

export const AssistantInferenceResultSchema = z.strictObject({ responseId: z.string().min(1).max(256), model: AssistantModelSlugSchema,
  output: z.array(AssistantResponseItemSchema).min(1).max(32), usage: AssistantCallUsageSchema,
});
export type AssistantInferenceResult = z.infer<typeof AssistantInferenceResultSchema>;
const AssistantFunctionDefinitionSchema = z.strictObject({ type: z.literal("function"), name: FunctionNameSchema,
  description: z.string().min(1).max(4000), strict: z.literal(true), parameters: z.record(z.string(), JsonValueSchema).refine(value => {
    const strict = (node: unknown): boolean => {
      if (Array.isArray(node)) return node.every(strict);
      if (typeof node !== "object" || node === null) return true;
      if ("type" in node && node.type === "object" || "properties" in node) {
        if (!("properties" in node) || typeof node.properties !== "object" || node.properties === null || Array.isArray(node.properties)
          || !("additionalProperties" in node) || node.additionalProperties !== false || !("required" in node) || !Array.isArray(node.required)
          || node.required.length !== Object.keys(node.properties).length) return false;
        const required = node.required;
        if (!Object.keys(node.properties).every(key => required.includes(key))) return false;
      }
      return Object.values(node).every(strict);
    };
    return value.type === "object" && strict(value);
  }),
});
export const ASSISTANT_MAX_TOOLS = 23;
export const AssistantFunctionNamespaceSchema = z.strictObject({ type: z.literal("namespace"), name: FunctionNameSchema,
  description: z.string().min(1).max(4000), tools: z.array(AssistantFunctionDefinitionSchema).min(1).max(ASSISTANT_MAX_TOOLS),
});
export type AssistantFunctionNamespace = z.infer<typeof AssistantFunctionNamespaceSchema>;
export const AssistantInferenceRequestSchema = z.strictObject({ model: AssistantModelSlugSchema,
  reasoning: z.strictObject({ effort: z.enum(["low", "medium", "high", "xhigh", "max"]) }),
  input: z.array(AssistantInputItemSchema).min(1).max(128), tools: z.array(AssistantFunctionNamespaceSchema).max(8),
}).superRefine((value, context) => {
  const namespaces = new Set<string>(), calls = new Map<string, { namespace: string; name: string; settled: boolean }>();
  for (const namespace of value.tools) {
    if (namespaces.has(namespace.name) || new Set(namespace.tools.map(tool => tool.name)).size !== namespace.tools.length) context.addIssue({ code: "custom", message: "Duplicate assistant function identity" });
    namespaces.add(namespace.name);
  }
  for (const item of value.input) {
    if (!("type" in item)) continue;
    if (item.type === "function_call") {
      const namespace = value.tools.find(namespace => namespace.name === item.namespace);
      if (namespace?.tools.filter(tool => tool.name === item.name).length !== 1) context.addIssue({ code: "custom", message: "Unknown assistant function identity" });
      if (calls.has(item.call_id)) context.addIssue({ code: "custom", message: "Duplicate assistant call identity" });
      calls.set(item.call_id, { namespace: item.namespace, name: item.name, settled: false });
    } else if (item.type === "function_call_output") {
      const call = calls.get(item.call_id);
      if (call === undefined || call.settled || call.namespace !== item.namespace || call.name !== item.name) context.addIssue({ code: "custom", message: "Unbound assistant function output" });
      else call.settled = true;
    }
  }
  if ([...calls.values()].some(call => !call.settled)) context.addIssue({ code: "custom", message: "Missing assistant function output" });
});
export type AssistantInferenceRequest = z.infer<typeof AssistantInferenceRequestSchema>;

/** Gate 50 history: 20 chats per profile, 200 messages per chat, absolute 30-day expiry. */
export const ASSISTANT_CHATS_MAX = 20;
export const ASSISTANT_MESSAGES_MAX = 200;
export const ASSISTANT_CHAT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const ASSISTANT_HISTORY_BODY_MAX_BYTES = 1024 * 1024;
/** Per-profile stored metadata (titles, drafts and message display text of unexpired chats), in UTF-16 units. */
export const ASSISTANT_HISTORY_METADATA_MAX_UNITS = 2_000_000;
const Revision = z.number().int().positive();
const Title = z.string().trim().min(1).max(200);
const Draft = z.string().max(4000);

const AssistantImportNoticeSchema = z.enum(["unknown", "proposal-expired"]);

export const AssistantConversationRecordSchema = z.strictObject({
  id: z.uuid(), profileId: z.uuid(), revision: Revision, selectedAt: z.iso.datetime().nullable(), title: Title, draft: Draft, composer: Draft,
  importTotal: z.number().int().min(0).max(ASSISTANT_MESSAGES_MAX), importNotice: AssistantImportNoticeSchema.nullable(),
  createdAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
});
export type AssistantConversationRecord = z.infer<typeof AssistantConversationRecordSchema>;
export const AssistantMessageRecordSchema = z.strictObject({
  id: z.uuid(), conversationId: z.uuid(), ordinal: z.number().int().min(1), role: AssistantMessageRoleSchema, kind: AssistantMessageKindSchema,
  modelText: z.string().max(16_000).nullable(), subjectRef: AssistantRequestSchema.shape.subjectRef.unwrap().nullable(), actionId: z.uuid().nullable(),
  delivery: AssistantDeliverySchema, code: FailureCode.nullable(), text: DisplayText, createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
}).refine(value => (value.kind === "inert") === (value.modelText === null)
  && (value.kind === "turn") === (value.role === "operator" && value.delivery !== "settled") && (value.kind === "turn" || value.delivery === "settled")
  && (value.code !== null) === (value.delivery === "refused") && (value.subjectRef === null || value.kind === "turn")
  && (value.actionId !== null) === (value.kind === "proposal" || value.kind === "decision"), "assistant message fields disagree with its kind");
export type AssistantMessageRecord = z.infer<typeof AssistantMessageRecordSchema>;

/** What the browser reads: never replay text or the selected-run reference. */
const AssistantChatSummarySchema = z.strictObject({ id: z.uuid(), title: Title, revision: Revision, createdAt: z.iso.datetime(), expiresAt: z.iso.datetime() });
const AssistantHistoryViewSchema = z.strictObject({ chats: z.array(AssistantChatSummarySchema).max(ASSISTANT_CHATS_MAX), selectedId: z.uuid().nullable() });
export type AssistantHistoryView = z.infer<typeof AssistantHistoryViewSchema>;

const AssistantConversationViewSchema = z.strictObject({
  id: z.uuid(), title: Title, revision: Revision, draft: Draft, composer: Draft,
  importTotal: z.number().int().min(0).max(ASSISTANT_MESSAGES_MAX), importNotice: AssistantImportNoticeSchema.nullable(),
  messages: z.array(AssistantStoredMessageSchema).max(ASSISTANT_MESSAGES_MAX),
});
const Target = { conversationId: z.uuid() };
const Cas = { ...Target, expectedRevision: Revision };
const AssistantImportMessageSchema = z.strictObject({ messageId: z.uuid(), role: AssistantMessageRoleSchema, text: DisplayText });
export const AssistantHistoryOperationSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("create"), ...Target, title: Title }),
  z.strictObject({ operation: z.literal("rename"), ...Cas, title: Title }),
  z.strictObject({ operation: z.literal("select"), ...Cas }),
  z.strictObject({ operation: z.literal("clear"), ...Cas }),
  z.strictObject({ operation: z.literal("draft"), ...Target, draft: Draft, composer: Draft }),
  z.strictObject({ operation: z.literal("local"), ...Cas, messageId: z.uuid(), text: DisplayText.min(1) }),
  z.strictObject({ operation: z.literal("import"), ...Target, title: Title, draft: Draft, composer: Draft, notice: AssistantImportNoticeSchema.nullable(),
    total: z.number().int().min(0).max(ASSISTANT_MESSAGES_MAX), start: z.number().int().min(1),
    messages: z.array(AssistantImportMessageSchema).max(ASSISTANT_MESSAGES_MAX) })
    .refine(value => value.start + value.messages.length - 1 <= value.total && (value.messages.length > 0 || (value.total === 0 && value.start === 1)), "import batch outside its transcript"),
]);
export type AssistantHistoryOperation = z.infer<typeof AssistantHistoryOperationSchema>;
export const AssistantHistoryResultSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("saved"), conversationId: z.uuid(), revision: Revision }),
  z.strictObject({ state: z.literal("cleared"), conversationId: z.uuid(), transmissionMayHaveStarted: z.boolean() }),
  z.strictObject({ state: z.literal("refused"), code: FailureCode }),
]);
export type AssistantHistoryResult = z.infer<typeof AssistantHistoryResultSchema>;

const AssistantReceiptSchema = z.strictObject({
  conversationId: z.uuid(), messageId: z.uuid(), ordinal: z.number().int().min(1), revision: Revision, delivery: AssistantDeliverySchema.exclude(["settled"]),
});
export type AssistantReceipt = z.infer<typeof AssistantReceiptSchema>;

const ReplyTextSchema = z.string().min(1).max(8000);

const WorkbookCellLocationSchema = WorkbookCellChangeSchema.pick({ sheetId: true, rowId: true, fieldId: true });
const PersonRunIdentitySchema = z.strictObject({ runId: RunIdSchema, inputSchemaHash: FingerprintSchema, inputFingerprint: FingerprintSchema });
export const AssistantDataPageSchema = z.enum(["spreadsheets", "explorer", "analytics"]);
export const AssistantQueueFilterSchema = z.union([QueueStatusSchema, z.enum(["all", "needsYou"])]);
const AssistantRunDataTargetSchema = z.strictObject({ kind: z.literal("run"), runId: RunIdSchema, day: LocalDateSchema, section: RunDetailSectionSchema });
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
export const AssistantHistoryWireSchema = AssistantHistoryViewSchema.safeExtend({
  needsYou: z.number().int().nonnegative(),
  watchEvents: z.array(AssistantRunWatchEventSchema).max(ASSISTANT_CHATS_MAX * ASSISTANT_MESSAGES_MAX).optional(),
});
export type AssistantHistoryWire = z.infer<typeof AssistantHistoryWireSchema>;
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
const AssistantPlanStepStateSchema = z.enum(["pending", "running", "done", "failed", "skipped", "waiting-for-yes"]);
export type AssistantPlanStepState = z.infer<typeof AssistantPlanStepStateSchema>;
export const AssistantReplyPartSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("plan"), steps: z.array(z.strictObject({ runs: z.array(AssistantInlineSchema).min(1).max(50), state: AssistantPlanStepStateSchema })).min(1).max(12) }),
  z.strictObject({ kind: z.literal("text"), runs: z.array(AssistantInlineSchema).min(1).max(500), editId: z.uuid().optional() }),
  z.strictObject({ kind: z.literal("bullets"), items: z.array(z.array(AssistantInlineSchema).min(1).max(500)).min(1).max(20),
    report: z.literal("separations-cross-check").optional() }),
  AssistantSessionPartSchema,
  z.strictObject({ kind: z.literal("answered"), attribution: AssistantCommandAttributionSchema, at: IsoInstantSchema }),
]);
export type AssistantReplyPart = z.infer<typeof AssistantReplyPartSchema>;
/** Semantic UTF-16 shown text; metadata and model replay are not display units. */
export function assistantReplyDisplayUnits(parts: readonly AssistantReplyPart[]): number {
  let display = 0;
  for (const part of parts) {
    if (part.kind === "session") display += part.label.length + part.meta.length;
    if (part.kind === "text" || part.kind === "bullets" || part.kind === "plan") for (const run of part.kind === "text" ? part.runs : part.kind === "plan" ? part.steps.flatMap(step => step.runs) : part.items.flat())
      display += run.kind === "link" ? run.label.length : run.kind === "value" ? run.value.length + (run.previous?.length ?? 0) : run.text.length;
  }
  return display;
}
const crossCheckReport = (parts: readonly AssistantReplyPart[]) => parts.some(part => part.kind === "bullets" && part.report === "separations-cross-check");
const replyByteLimit = (parts: readonly AssistantReplyPart[]) => crossCheckReport(parts) ? 240_000 : 80_000;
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

const AssistantUnrecordedPartsSchema = z.union([
  z.tuple([]),
  z.tuple([z.strictObject({ kind: z.literal("text"), runs: z.tuple([z.strictObject({ kind: z.literal("plain"), text: ReplyTextSchema })]) })]),
]);
export const AssistantM1MessagePayloadSchema = z.union([
  z.strictObject({ parts: AssistantUnrecordedPartsSchema, recording: z.strictObject({ kind: z.literal("unrecorded"), usage: z.strictObject({ state: z.literal("unrecorded") }) }) }),
  z.strictObject({ parts: z.tuple([z.strictObject({ kind: z.literal("text"), runs: z.tuple([
    z.strictObject({ kind: z.literal("plain"), text: ReplyTextSchema }),
    z.strictObject({ kind: z.literal("link"), label: ReplyLabelSchema, target: AssistantRunDataTargetSchema }),
  ]) })]), recording: z.strictObject({ kind: z.literal("run-watch") }) }),
  z.strictObject({ parts: AssistantReplyPartsSchema, recording: z.strictObject({ kind: z.literal("accepted-turn"), acceptedTurn: AssistantAcceptedTurnSchema,
    usage: z.union([z.strictObject({ state: z.literal("pending") }), AssistantTurnUsageSchema]),
  }) }),
  z.strictObject({ parts: AssistantReplyPartsSchema, recording: z.strictObject({ kind: z.literal("reply"), acceptedMessageId: z.uuid(), navigation: AssistantDataTargetSchema.optional() }) }),
]).refine(payload => new TextEncoder().encode(JSON.stringify(payload)).byteLength <= replyByteLimit(payload.parts), "assistant-message-payload-budget-exceeded");
export type AssistantM1MessagePayload = z.infer<typeof AssistantM1MessagePayloadSchema>;

const { text: _m1Text, ...M1MessageFields } = AssistantMessageRecordSchema.shape;
export const AssistantM1MessageRecordSchema = z.strictObject({ ...M1MessageFields, payload: AssistantM1MessagePayloadSchema }).superRefine((row, context) => {
  if ((row.kind === "inert") !== (row.modelText === null)
    || (row.kind === "turn") !== (row.role === "operator" && row.delivery !== "settled") || row.kind !== "turn" && row.delivery !== "settled"
    || (row.code !== null) !== (row.delivery === "refused") || row.subjectRef !== null && row.kind !== "turn"
    || (row.actionId !== null) !== (row.kind === "proposal" || row.kind === "decision")) context.addIssue({ code: "custom", message: "assistant-message-kind-mismatch" });
  const recording = row.payload.recording;
  if (recording.kind === "accepted-turn") {
    const turn = recording.acceptedTurn;
    if (row.kind !== "turn" || row.role !== "operator" || row.id !== turn.messageId || row.conversationId !== turn.conversationId
      || row.ordinal !== turn.ordinal || row.createdAt !== turn.acceptedAt
      || row.delivery === "sending" && recording.usage.state !== "pending"
      || (row.delivery === "answered" || row.delivery === "refused") && recording.usage.state === "pending") context.addIssue({ code: "custom", message: "assistant-accepted-turn-mismatch" });
  } else if (recording.kind === "reply" && (row.role !== "assistant" || row.kind === "turn" || row.kind === "inert")) {
    context.addIssue({ code: "custom", message: "assistant-reply-kind-mismatch" });
  } else if (recording.kind === "run-watch" && (row.role !== "assistant" || row.kind !== "inert")) {
    context.addIssue({ code: "custom", message: "assistant-run-watch-message-kind-mismatch" });
  }
});
export type AssistantM1MessageRecord = z.infer<typeof AssistantM1MessageRecordSchema>;
export const AssistantM1ConversationViewSchema = AssistantConversationViewSchema.extend({
  messages: z.array(AssistantStoredMessageSchema.omit({ text: true }).extend({ payload: AssistantM1MessagePayloadSchema })).max(ASSISTANT_MESSAGES_MAX),
});
/** The served chat read: its rows and the current view of each session chip it holds. */
const ChainPlain = z.strictObject({ kind: z.literal("plain"), text: ReplyTextSchema });
const ChainTextRuns = z.array(ChainPlain).length(1);
export const AssistantChainProgressSchema = z.strictObject({
  id: z.uuid(), state: z.enum(["running", "stopped"]),
  parts: z.array(z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("plan"), steps: z.array(z.strictObject({ runs: ChainTextRuns, state: AssistantPlanStepStateSchema })).min(1).max(5) }),
    z.strictObject({ kind: z.literal("text"), runs: ChainTextRuns }),
    AssistantSessionPartSchema,
  ])).min(1).max(1 + ASSISTANT_START_ROWS_MAX),
});
export const AssistantM1ConversationWireSchema = AssistantM1ConversationViewSchema.extend({
  sessions: z.array(AssistantSessionViewSchema).max(ASSISTANT_MESSAGES_MAX),
  chain: AssistantChainProgressSchema.optional(),
  turnQueue: AssistantTurnQueueSchema.optional(),
  crossCheck: z.strictObject({ messageId: z.uuid(), label: z.literal("Cross-check · Separations tracker"), completed: z.number().int().nonnegative(),
    total: z.number().int().min(1).max(200), stopping: z.boolean(),
  }).refine(progress => progress.completed <= progress.total).optional(),
});
export type AssistantM1ConversationWire = z.infer<typeof AssistantM1ConversationWireSchema>;
export type AssistantM1ConversationView = z.infer<typeof AssistantM1ConversationViewSchema>;
export const AssistantM1SettlementSchema = z.strictObject({ delivery: AssistantDeliverySchema.extract(["answered", "refused", "delivery-unknown"]),
  code: FailureCode.optional(), usage: AssistantTurnUsageSchema,
  reply: z.strictObject({ id: z.uuid(), kind: AssistantMessageKindSchema.extract(["answer", "proposal"]), parts: AssistantReplyPartsSchema, modelText: z.string().max(16_000), actionId: z.uuid().optional(),
    navigation: AssistantDataTargetSchema.optional() }).optional(),
}).refine(value => (value.delivery === "refused") === (value.code !== undefined)
  && (value.reply === undefined || (value.reply.kind === "proposal") === (value.reply.actionId !== undefined)), "assistant-settlement-mismatch");
export type AssistantM1Settlement = z.infer<typeof AssistantM1SettlementSchema>;

const AssistantM1UsageSnapshotSchema = z.union([z.strictObject({ state: z.literal("pending") }), AssistantTurnUsageSchema]);
const AssistantM1DiagnosticSchema = z.union([
  z.strictObject({ code: z.literal("ASSISTANT_USAGE_LOG_UNAVAILABLE") }),
  z.strictObject({ code: z.literal("CHATGPT_RESOURCE_CLOSURE_UNPROVED") }),
]);
export const ASSISTANT_M1_READ_RETRY_FAILURES = Object.freeze(["ASSISTANT_READ_UNAVAILABLE", "ASSISTANT_CONTEXT_UNAVAILABLE", "ASSISTANT_RESPONSE_FAILED",
  "ASSISTANT_RESPONSE_INCOMPLETE", "ASSISTANT_RESPONSE_REFUSED", "ASSISTANT_USAGE_LIMIT", "CHATGPT_RATE_LIMITED", "ASSISTANT_CANCELLED"] as const);
const AssistantM1NoReplySchema = z.strictObject({ state: z.literal("no-reply"), reason: FailureCode, canRetry: z.boolean(),
  turn: z.strictObject({ acceptedTurn: AssistantAcceptedTurnSchema, usage: AssistantTurnUsageSchema }).nullable(),
}).refine(value => !value.canRetry || value.turn !== null && value.turn.acceptedTurn.proposalAnswer === null
  && ASSISTANT_M1_READ_RETRY_FAILURES.some(reason => reason === value.reason), "retry requires a recorded effect-free read refusal");
export const AssistantM1RespondEnvelopeSchema = z.union([
  z.strictObject({ kind: z.literal("result"), result: z.union([
    z.strictObject({ state: z.literal("answered"), reply: AssistantReplySchema }), AssistantM1NoReplySchema,
  ]), receipt: AssistantReceiptSchema.optional(), diagnostic: AssistantM1DiagnosticSchema.optional() }),
  z.strictObject({ kind: z.literal("delivery"), receipt: AssistantReceiptSchema, acceptedTurn: AssistantAcceptedTurnSchema,
    usage: AssistantM1UsageSnapshotSchema, history: z.discriminatedUnion("state", [
      z.strictObject({ state: z.literal("observed") }), z.strictObject({ state: z.literal("unavailable"), code: FailureCode }),
    ]), diagnostic: AssistantM1DiagnosticSchema.optional() }),
]).superRefine((envelope, context) => {
  const accepted = envelope.kind === "delivery" ? envelope.acceptedTurn : envelope.result.state === "answered" ? envelope.result.reply.acceptedTurn : envelope.result.turn?.acceptedTurn;
  const receipt = envelope.receipt;
  if (accepted === undefined ? receipt !== undefined : receipt === undefined || receipt.conversationId !== accepted.conversationId
    || receipt.messageId !== accepted.messageId || receipt.ordinal !== accepted.ordinal || receipt.revision < accepted.acceptedRevision) {
    context.addIssue({ code: "custom", message: "assistant-receipt-identity-mismatch" });
  }
  if (envelope.kind === "result") {
    if (envelope.result.state === "answered" && receipt?.delivery !== "answered"
      || envelope.result.state === "no-reply" && envelope.result.turn !== null && receipt?.delivery !== "refused"
      || envelope.diagnostic !== undefined && envelope.result.state === "no-reply" && envelope.result.canRetry) context.addIssue({ code: "custom", message: "assistant-result-delivery-mismatch" });
  } else if (envelope.history.state === "unavailable" && envelope.receipt.delivery !== "delivery-unknown"
    || envelope.history.state === "observed" && (envelope.receipt.delivery === "sending" && envelope.usage.state !== "pending"
      || (envelope.receipt.delivery === "answered" || envelope.receipt.delivery === "refused") && envelope.usage.state === "pending")) {
    context.addIssue({ code: "custom", message: "assistant-usage-delivery-mismatch" });
  }
});
export type AssistantM1RespondEnvelope = z.infer<typeof AssistantM1RespondEnvelopeSchema>;

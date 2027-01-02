import { z } from "zod";
import { AssistantMessageRoleSchema } from "../primitives.js";
import {
  AssistantDeliverySchema, AssistantMessageKindSchema, AssistantRequestSchema,
  AssistantStoredMessageSchema,
} from "./edits.js";
import { DisplayText, FailureCode } from "./vocabulary.js";
import { AssistantRunWatchEventSchema } from "./reply-parts.js";

export const ASSISTANT_CHATS_MAX = 20;
export const ASSISTANT_MESSAGES_MAX = 200;
export const ASSISTANT_CHAT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const ASSISTANT_HISTORY_BODY_MAX_BYTES = 1024 * 1024;

export const ASSISTANT_HISTORY_METADATA_MAX_UNITS = 2_000_000;
const Revision = z.number().int().positive();
const EditToken = z.string().length(64).regex(/^[0-9a-f]+$/u);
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

const AssistantChatSummarySchema = z.strictObject({ id: z.uuid(), title: Title, revision: Revision, editToken: EditToken, createdAt: z.iso.datetime(), expiresAt: z.iso.datetime() });
const AssistantHistoryViewSchema = z.strictObject({ chats: z.array(AssistantChatSummarySchema).max(ASSISTANT_CHATS_MAX), selectedId: z.uuid().nullable() });
export type AssistantHistoryView = z.infer<typeof AssistantHistoryViewSchema>;

export const AssistantConversationViewSchema = z.strictObject({
  id: z.uuid(), title: Title, revision: Revision, draft: Draft, composer: Draft,
  importTotal: z.number().int().min(0).max(ASSISTANT_MESSAGES_MAX), importNotice: AssistantImportNoticeSchema.nullable(),
  messages: z.array(AssistantStoredMessageSchema).max(ASSISTANT_MESSAGES_MAX),
});
const Target = { conversationId: z.uuid() };
const Cas = { ...Target, expectedRevision: Revision };
const EditCas = { ...Cas, expectedEditToken: EditToken };
const AssistantImportMessageSchema = z.strictObject({ messageId: z.uuid(), role: AssistantMessageRoleSchema, text: DisplayText });
export const AssistantHistoryOperationSchema = z.discriminatedUnion("operation", [
  z.strictObject({ operation: z.literal("create"), ...Target, title: Title }),
  z.strictObject({ operation: z.literal("rename"), ...EditCas, title: Title }),
  z.strictObject({ operation: z.literal("select"), ...Cas }),
  z.strictObject({ operation: z.literal("clear"), ...EditCas }),
  z.strictObject({ operation: z.literal("draft"), ...Target, draft: Draft, composer: Draft,
    previous: AssistantConversationRecordSchema.pick({ draft: true, composer: true }).optional() }),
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

export const AssistantReceiptSchema = z.strictObject({
  conversationId: z.uuid(), messageId: z.uuid(), ordinal: z.number().int().min(1), revision: Revision, delivery: AssistantDeliverySchema.exclude(["settled"]),
});
export type AssistantReceipt = z.infer<typeof AssistantReceiptSchema>;

export const AssistantHistoryWireSchema = AssistantHistoryViewSchema.safeExtend({
  needsYou: z.number().int().nonnegative(),
  watchEvents: z.array(AssistantRunWatchEventSchema).max(ASSISTANT_CHATS_MAX * ASSISTANT_MESSAGES_MAX).optional(),
});
export type AssistantHistoryWire = z.infer<typeof AssistantHistoryWireSchema>;

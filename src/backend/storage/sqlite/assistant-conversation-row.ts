import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ASSISTANT_INCARNATION_SCHEMA_VERSION } from "../../../models/config/authority-schema-versions.js";
import { ASSISTANT_CHAT_TTL_MS, AssistantConversationRecordSchema, type AssistantConversationRecord, type AssistantHistoryView } from "../../../models/dashboard/assistant.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { TurnQueuePayloadSchema } from "./assistant-queued-turns.js";

const Iso = z.iso.datetime();
const editKey = randomBytes(32);
export const SelectionTimestampSchema = Iso.refine(value => Number.isFinite(Date.parse(value)));
const PredecessorConversationPayloadSchema = z.strictObject({ title: z.string(), turnQueue: TurnQueuePayloadSchema.optional() });
const ConversationPayloadSchema = PredecessorConversationPayloadSchema.extend({ incarnation: z.uuid() });
const ConversationRowSchema = z.strictObject({ id: z.uuid(), profile_id: z.uuid(), revision: z.number().int().positive(),
  selected_at: SelectionTimestampSchema.nullable(), payload_json: z.string(), draft: z.string(), composer: z.string(),
  import_total: z.number().int(), import_notice: z.string().nullable(), created_at: Iso, expires_at: Iso });

function parseConversationRow<Payload extends z.infer<typeof PredecessorConversationPayloadSchema>>(input: unknown, payloadSchema: z.ZodType<Payload>) {
  const row = ConversationRowSchema.parse(input);
  const payload = payloadSchema.parse(JSON.parse(row.payload_json));
  const record = AssistantConversationRecordSchema.parse({ id: row.id, profileId: row.profile_id, revision: row.revision, selectedAt: row.selected_at,
    title: payload.title, draft: row.draft, composer: row.composer, importTotal: row.import_total, importNotice: row.import_notice, createdAt: row.created_at, expiresAt: row.expires_at });
  if (Date.parse(record.expiresAt) - Date.parse(record.createdAt) !== ASSISTANT_CHAT_TTL_MS) throw new Error("assistant-conversation-expiry-invalid");
  const items = payload.turnQueue?.items ?? [];
  const ids = new Set(items.map(item => item.request.messageId)), attachments = items.flatMap(item => item.request.attachments ?? []);
  if (items.some(item => item.request.conversationId !== record.id) || ids.size !== items.length || new Set(attachments).size !== attachments.length) {
    throw new Error("assistant-turn-queue-membership-invalid");
  }
  return { record, payload };
}

export function readConversationRow(input: unknown, schemaVersion: number): AssistantConversationRecord {
  return schemaVersion < ASSISTANT_INCARNATION_SCHEMA_VERSION
    ? parseConversationRow(input, PredecessorConversationPayloadSchema).record
    : parseConversationRow(input, ConversationPayloadSchema).record;
}

export function editableConversationFromRow(input: unknown) {
  const { record, payload } = parseConversationRow(input, ConversationPayloadSchema);
  return { ...record, incarnation: payload.incarnation, turnQueue: payload.turnQueue ?? { revision: 0, items: [] } };
}

type EditableConversation = ReturnType<typeof editableConversationFromRow>;

export function newConversationPayload(title: string): string {
  return canonicalJsonStringify(ConversationPayloadSchema.parse({ title, incarnation: randomUUID() }));
}

export function updatedConversationPayload(
  chat: EditableConversation, title: string, turnQueue: EditableConversation["turnQueue"],
): string {
  return canonicalJsonStringify(ConversationPayloadSchema.parse({ title, turnQueue, incarnation: chat.incarnation }));
}

function editDigest(chat: EditableConversation): Buffer {
  return createHmac("sha256", editKey).update(canonicalJsonStringify(chat)).digest();
}

export function matchesEditToken(chat: EditableConversation, token: string): boolean {
  return timingSafeEqual(editDigest(chat), Buffer.from(token, "hex"));
}

export function conversationHistoryView(chats: readonly EditableConversation[]): AssistantHistoryView {
  const selected = chats.reduce<EditableConversation | undefined>((latest, chat) => chat.selectedAt !== null
    && (latest?.selectedAt == null || Date.parse(chat.selectedAt) > Date.parse(latest.selectedAt)) ? chat : latest, undefined);
  return {
    chats: chats.map(chat => ({ id: chat.id, title: chat.title, revision: chat.revision, editToken: editDigest(chat).toString("hex"),
      createdAt: chat.createdAt, expiresAt: chat.expiresAt })),
    selectedId: selected?.id ?? null,
  };
}

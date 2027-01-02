import { z } from "zod";
import { ASSISTANT_CHAT_TTL_MS, AssistantConversationRecordSchema } from "../../../models/dashboard/assistant.js";
import { TurnQueuePayloadSchema } from "./assistant-queued-turns.js";

const Iso = z.iso.datetime();
export const SelectionTimestampSchema = Iso.refine(value => Number.isFinite(Date.parse(value)));
export const ConversationPayloadSchema = z.strictObject({ title: z.string(), turnQueue: TurnQueuePayloadSchema.optional() });
const ConversationRowSchema = z.strictObject({ id: z.uuid(), profile_id: z.uuid(), revision: z.number().int().positive(),
  selected_at: SelectionTimestampSchema.nullable(), payload_json: z.string(), draft: z.string(), composer: z.string(),
  import_total: z.number().int(), import_notice: z.string().nullable(), created_at: Iso, expires_at: Iso });

export function readConversationRow(input: unknown) {
  const row = ConversationRowSchema.parse(input);
  const payload = ConversationPayloadSchema.parse(JSON.parse(row.payload_json));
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

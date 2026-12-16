import { z } from "zod";
import type { AssistantInputItem } from "./messages.js";
import { FailureCode } from "./vocabulary.js";

export const ASSISTANT_ATTACHMENTS_PER_SEND = 10;

const Base64 = z.string().min(4).regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$/u);
const MediaUrl = (prefix: RegExp) => z.string().refine(url => { const match = prefix.exec(url); return match !== null && Base64.safeParse(url.slice(match[0].length)).success; });
/** Attachment content parts: original images and PDFs as data URLs, text as text. */
export const AssistantUserContentPartSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("input_text"), text: z.string().min(1).max(80_000) }),
  z.strictObject({ type: z.literal("input_image"), image_url: MediaUrl(/^data:image\/(?:png|jpeg|webp);base64,/u), detail: z.literal("high") }),
  z.strictObject({ type: z.literal("input_file"), filename: z.string().regex(/^attachment-[1-9][0-9]{0,3}\.pdf$/u), file_data: MediaUrl(/^data:application\/pdf;base64,/u) }),
]);
export type AssistantUserContentPart = z.infer<typeof AssistantUserContentPartSchema>;

/** Context bounds for attachments, replay included: decoded media, attachment text, and the complete outbound request. */
export const ASSISTANT_CONTEXT_MEDIA_MAX_BYTES = 20 * 1024 * 1024;
export const ASSISTANT_CONTEXT_TEXT_MAX_BYTES = 48 * 1024;
export const ASSISTANT_REQUEST_MAX_BYTES = 28 * 1024 * 1024;
/** The content parts of a user turn that carries attachments; empty for every other item. */
export const assistantUserParts = (item: AssistantInputItem): readonly AssistantUserContentPart[] =>
  "type" in item || item.role !== "user" || typeof item.content === "string" ? [] : item.content;
/** The Base64 payload of every image and PDF part: its characters are exempt from structure budgets, its decoded bytes count toward the media bound. */
export function assistantInputMedia(input: readonly AssistantInputItem[]): Readonly<{ base64Chars: number; bytes: number }> {
  let base64Chars = 0, bytes = 0;
  for (const item of input) {
    for (const part of assistantUserParts(item)) {
      if (part.type === "input_text") continue;
      const url = part.type === "input_image" ? part.image_url : part.file_data, payload = url.slice(url.indexOf(",") + 1);
      base64Chars += payload.length;
      bytes += payload.length / 4 * 3 - (payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0);
    }
  }
  return { base64Chars, bytes };
}

/** Gate 50 attachments: images and PDFs reach the model as originals, text as text; spreadsheets stay local. */
export const ASSISTANT_ATTACHMENT_TYPES = Object.freeze({
  "image/png": { extensions: ["png"], maxBytes: 5 * 1024 * 1024, content: "image" },
  "image/jpeg": { extensions: ["jpg", "jpeg"], maxBytes: 5 * 1024 * 1024, content: "image" },
  "image/webp": { extensions: ["webp"], maxBytes: 5 * 1024 * 1024, content: "image" },
  "application/pdf": { extensions: ["pdf"], maxBytes: 10 * 1024 * 1024, content: "file" },
  "text/plain": { extensions: ["txt"], maxBytes: 32 * 1024, content: "text" },
  "text/markdown": { extensions: ["md"], maxBytes: 32 * 1024, content: "text" },
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": { extensions: ["xlsx"], maxBytes: 10 * 1024 * 1024, content: "none" },
  "text/csv": { extensions: ["csv"], maxBytes: 2 * 1024 * 1024, content: "none" },
} as const);
export type AssistantAttachmentMediaType = keyof typeof ASSISTANT_ATTACHMENT_TYPES;
export const AssistantAttachmentMediaTypeSchema = z.enum(Object.keys(ASSISTANT_ATTACHMENT_TYPES) as [AssistantAttachmentMediaType, ...AssistantAttachmentMediaType[]]);
export const ASSISTANT_ATTACHMENT_STAGE_TTL_MS = 15 * 60 * 1000;
export const ASSISTANT_ATTACHMENT_UPLOAD_MS = 30_000;
export const ASSISTANT_ATTACHMENT_PROFILE_MAX_BYTES = 256 * 1024 * 1024;
/** A display-only basename: no separators or controls, at most 160 UTF-16 units and 640 UTF-8 bytes. */
export const AssistantAttachmentNameSchema = z.string().min(1).max(160).refine(name => !/[\\/\p{Cc}]/u.test(name) && name.isWellFormed()
  && new TextEncoder().encode(name).byteLength <= 640 && name.trim() === name && name !== "." && name !== "..", "assistant-attachment-name-invalid");
export const AssistantAttachmentRecordSchema = z.strictObject({
  id: z.uuid(), conversationId: z.uuid(), messageId: z.uuid().nullable(), ordinal: z.number().int().min(1).max(ASSISTANT_ATTACHMENTS_PER_SEND).nullable(),
  mediaType: AssistantAttachmentMediaTypeSchema, name: AssistantAttachmentNameSchema, byteLength: z.number().int().positive(), sha256: z.string().regex(/^[0-9a-f]{64}$/u),
  createdAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
}).refine(record => (record.messageId === null) === (record.ordinal === null), "assistant-attachment-membership-invalid")
  .refine(record => record.byteLength <= ASSISTANT_ATTACHMENT_TYPES[record.mediaType].maxBytes, "assistant-attachment-too-large");
export type AssistantAttachmentRecord = z.infer<typeof AssistantAttachmentRecordSchema>;
/** The stage route's answer: the server-owned descriptor the composer shows and sends back by ID, or a fixed refusal. */
export const AssistantStageResultSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("staged"), attachment: z.strictObject({ id: z.uuid(), mediaType: AssistantAttachmentMediaTypeSchema, name: AssistantAttachmentNameSchema,
    byteLength: z.number().int().positive(), expiresAt: z.iso.datetime() }) }),
  z.strictObject({ state: z.literal("refused"), code: FailureCode }),
]);
export type AssistantStageResult = z.infer<typeof AssistantStageResultSchema>;

import { z } from 'zod';
import { ASSISTANT_FAILURES, AssistantMessageRecordSchema, type AssistantFailureCode } from '../../../models/dashboard/assistant.js';

// The old tab history, read once for its forward conversion.
const OldMessage = z.strictObject({ id: z.string().max(100), role: AssistantMessageRecordSchema.shape.role, text: z.string().max(8000),
  code: z.enum(Object.keys(ASSISTANT_FAILURES) as [AssistantFailureCode, ...AssistantFailureCode[]]).optional(),
  sources: z.array(z.strictObject({ id: z.string().max(140), title: z.string().max(500), excerpt: z.string().max(4000), version: z.string().max(200) })).max(8).optional() });
export const OldTranscript = z.strictObject({ draft: z.string().max(4000), composer: z.string().max(4000), messages: z.array(OldMessage).max(200),
  sequence: z.number().int().nonnegative(), interrupted: z.boolean(), proposalExpired: z.boolean() });
export const OldData = z.strictObject({ format: z.literal(1), profileId: z.uuid(),
  chats: z.array(z.strictObject({ id: z.uuid(), title: z.string().min(1).max(200), minutes: z.number().nonnegative(), group: z.enum(['Today', 'Yesterday', 'Earlier']) })).max(20),
  selected: z.string().max(100).optional(), transcripts: z.record(z.string(), OldTranscript),
}).refine(value => new Set(value.chats.map(chat => chat.id)).size === value.chats.length
  && (value.selected === undefined || value.chats.some(chat => chat.id === value.selected))
  && Object.keys(value.transcripts).every(id => value.chats.some(chat => chat.id === id)));
export type OldData = z.infer<typeof OldData>;

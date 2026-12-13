import type { z } from 'zod';
import { ASSISTANT_FAILURES, ASSISTANT_HISTORY_BODY_MAX_BYTES, ASSISTANT_HISTORY_METADATA_MAX_UNITS, type AssistantHistoryOperation } from '../../../models/dashboard/assistant.js';
import { deriveStableUuid } from '../../../rules/identity/stable-uuid.js';
import { replyText } from './assistant-reply-parts-model.js';
import { OldData, type OldTranscript } from './assistant-history-import.js';
import { block, reload, requireRevision, write, type HistoryStore } from './assistant-history-store.js';

const IMPORT_NAMESPACE = 'relay-assistant-history-import';

type Import = Extract<AssistantHistoryOperation, { operation: 'import' }>;
type Transcript = z.infer<typeof OldTranscript> | undefined;

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

function importNotice(transcript: Transcript) {
  if (transcript?.interrupted) return 'unknown' as const;
  return transcript?.proposalExpired ? 'proposal-expired' as const : null;
}

function importBase(chatId: string, title: string, transcript: Transcript, total: number) {
  return { operation: 'import' as const, conversationId: chatId, title, draft: transcript?.draft ?? '', composer: transcript?.composer ?? '',
    notice: importNotice(transcript), total };
}

export function importBatches(chatId: string, title: string, transcript: Transcript): Import[] {
  const messages = (transcript?.messages ?? []).map((message, index) => ({ messageId: deriveStableUuid(IMPORT_NAMESPACE, `${chatId}:${String(index + 1)}:${message.id}`),
    role: message.role, text: message.text }));
  const base = importBase(chatId, title, transcript, messages.length);
  if (messages.length === 0) return [{ ...base, start: 1, messages: [] }];
  const batches: Import[] = [];
  let start = 1;
  let batch: Import['messages'] = [];
  for (const message of messages) {
    if (batch.length > 0 && bytes({ ...base, start, messages: [...batch, message] }) > ASSISTANT_HISTORY_BODY_MAX_BYTES) {
      batches.push({ ...base, start, messages: batch });
      start += batch.length;
      batch = [];
    }
    batch.push(message);
  }
  batches.push({ ...base, start, messages: batch });
  return batches;
}

function parseOld(raw: string, profileId: string): OldData {
  if (raw.length > ASSISTANT_HISTORY_METADATA_MAX_UNITS) throw Error('ASSISTANT_HISTORY_INVALID');
  const old = OldData.parse(JSON.parse(raw));
  if (old.profileId !== profileId) throw Error('ASSISTANT_HISTORY_INVALID');
  return old;
}

function chatImported(store: HistoryStore, old: OldData, chat: OldData['chats'][number]): boolean {
  const served = store.conversations.get(chat.id), transcript = old.transcripts[chat.id];
  const batches = importBatches(chat.id, chat.title, transcript), expected = batches.flatMap(batch => batch.messages);
  return served !== undefined && served.title === chat.title && served.draft === (transcript?.draft ?? '') && served.composer === (transcript?.composer ?? '')
    && served.importTotal === expected.length && served.importNotice === batches[0]?.notice
    && expected.every((message, index) => {
      const row = served.messages[index];
      return row !== undefined && row.id === message.messageId && row.ordinal === index + 1 && row.role === message.role && replyText(row.payload.parts) === message.text;
    });
}

async function importOld(store: HistoryStore, old: OldData): Promise<void> {
  for (const chat of old.chats) for (const batch of importBatches(chat.id, chat.title, old.transcripts[chat.id])) await write(store, batch);
  const selected = old.selected ?? old.chats[0]?.id;
  await reload(store, true);
  if (selected !== undefined && store.view.selectedId !== selected) {
    await write(store, { operation: 'select', conversationId: selected, expectedRevision: requireRevision(store, selected) });
    await reload(store, true);
  }
  const complete = store.view.selectedId === (selected ?? null) && old.chats.every(chat => chatImported(store, old, chat));
  if (!complete) throw Error('ASSISTANT_HISTORY_UNSAVED');
}

export async function convertOldHistory(store: HistoryStore, raw: string, forget: () => void): Promise<void> {
  let old: OldData;
  try { old = parseOld(raw, store.profileId); } catch {
    block(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
    return;
  }
  try {
    await importOld(store, old);
    forget();
  } catch { block(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED); }
}

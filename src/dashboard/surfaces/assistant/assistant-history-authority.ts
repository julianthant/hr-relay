import { ASSISTANT_FAILURES, type AssistantHistoryOperation, type AssistantHistoryResult } from '../../../models/dashboard/assistant.js';
import type { HistoryStore } from './assistant-history-store.js';

export function member(store: HistoryStore, id: string) {
  const raw = store.served.find(chat => chat.id === id), row = store.view.chats.find(chat => chat.id === id);
  if (!raw || !row || raw.createdAt !== row.createdAt || raw.revision > row.revision) return;
  if (raw.revision === row.revision && raw.title !== row.title) return;
  return row;
}

export function current(this: HistoryStore, id: string) {
  const row = member(this, id);
  if (!row) return;
  const minimum = this.minimum.get(id);
  if (minimum === 'cleared' || Math.max(row.revision, this.conversations.get(id)?.revision ?? 0) < (minimum ?? 0)) return;
  return row;
}

export function checkTarget(store: HistoryStore, operation: AssistantHistoryOperation) {
  if (operation.operation === 'create' || operation.operation === 'import') return;
  const id = operation.conversationId, row = store.current(id);
  const revision = Math.max(row?.revision ?? 0, store.conversations.get(id)?.revision ?? 0);
  if (row && (!('expectedRevision' in operation) || operation.expectedRevision === revision)) return;
  if (operation.operation === 'select') throw Error('HUB_CHAT_UNAVAILABLE');
  throw Error(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE, { cause: 'ASSISTANT_CONVERSATION_STALE' });
}

type Receipt = Exclude<AssistantHistoryResult, { state: 'refused' }>;

function advanceMinimum(store: HistoryStore, id: string, result: Extract<Receipt, { state: 'saved' }>) {
  const prior = store.minimum.get(id);
  if (prior !== 'cleared') store.minimum.set(id, Math.max(prior ?? 0, result.revision));
}

export function recordReceipt(store: HistoryStore, operation: AssistantHistoryOperation, result: Receipt) {
  if (operation.operation === 'create' || operation.operation === 'import') return;
  const id = operation.conversationId;
  if (result.conversationId === id) {
    if (operation.operation === 'clear' && result.state === 'cleared') {
      store.minimum.set(id, 'cleared');
      return;
    }
    if (operation.operation !== 'clear' && result.state === 'saved'
      && (operation.operation === 'draft' || result.revision === operation.expectedRevision + 1)) {
      advanceMinimum(store, id, result);
      if (operation.operation === 'select' || operation.operation === 'local') store.titles.get(id)?.advance();
      return;
    }
  }
  throw Error(operation.operation === 'select' ? 'HUB_CHAT_UNAVAILABLE' : ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED);
}

import type { AssistantHistoryView, AssistantM1ConversationWire } from '../../../models/dashboard/assistant.js';
import type { HistoryStore } from './assistant-history-store.js';

export function selectionAfter({ readOnlyReason, view: { selectedId } }: HistoryStore, list: AssistantHistoryView, before: string | null): string | null {
  const kept = readOnlyReason !== undefined || selectedId !== before;
  return kept && list.chats.some(chat => chat.id === selectedId) ? selectedId : list.selectedId;
}

function newestOf({ chats }: AssistantHistoryView, listed: AssistantHistoryView['chats'][number]): AssistantHistoryView['chats'][number] {
  const shown = chats.find(chat => chat.id === listed.id);
  return shown !== undefined && shown.revision > listed.revision ? shown : listed;
}

export function latestSummaries(store: HistoryStore, list: AssistantHistoryView, loaded: readonly AssistantM1ConversationWire[]) {
  const rows = list.chats.map(chat => newestOf(store.view, chat));
  for (const row of rows) {
    const current = store.conversations.get(row.id);
    const incoming = loaded.find(detail => detail.id === row.id);
    if (current && current.revision > row.revision && current.title !== row.title) return;
    if (incoming && incoming.revision > row.revision && incoming.title !== row.title) return;
  }
  return rows;
}

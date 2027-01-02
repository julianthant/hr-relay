import { ASSISTANT_FAILURES, type AssistantHistoryView, type AssistantM1ConversationWire } from '../../../models/dashboard/assistant.js';
import type { HistoryStore } from './assistant-history-store.js';

export function selectionAfter({ readOnlyReason, view: { selectedId } }: HistoryStore, list: AssistantHistoryView, before: string | null): string | null {
  const kept = readOnlyReason !== undefined || selectedId !== before;
  return kept && list.chats.some(chat => chat.id === selectedId) ? selectedId : list.selectedId;
}

export function readListedChats(
  store: HistoryStore, list: AssistantHistoryView,
  { all, before, read }: { all: boolean; before: string | null; read: (id: string) => Promise<AssistantM1ConversationWire> },
  loaded: readonly AssistantM1ConversationWire[] = [],
) {
  const { conversations } = store;
  const open = selectionAfter(store, list, before) ?? list.chats[0]?.id;
  const wanted = list.chats.filter(({ id, revision }) => all || (id === open || conversations.has(id)) && conversations.get(id)?.revision !== revision);
  return Promise.all(wanted.map(async ({ id, revision }) => {
    const known = loaded.find(detail => detail.id === id);
    if (known !== undefined && known.revision >= revision) return known;
    const detail = await read(id);
    if (detail.id !== id || detail.revision < revision) throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
    return detail;
  }));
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

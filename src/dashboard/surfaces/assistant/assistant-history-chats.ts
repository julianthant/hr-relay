import type { AssistantHistoryView } from '../../../models/dashboard/assistant.js';
import { systemClock } from '../../../rules/time/clock.js';
import type { HubChat, HubChatsPort } from '../shell/hub-shell-model.js';
import { changed, refresh, reload, requireRevision, write, type HistoryStore } from './assistant-history-store.js';

function chatOf(summary: AssistantHistoryView['chats'][number], now: number): HubChat {
  const created = new Date(summary.createdAt), today = new Date(now); today.setHours(0, 0, 0, 0);
  const days = Math.floor((today.getTime() - new Date(created).setHours(0, 0, 0, 0)) / 86_400_000);
  return { id: summary.id, title: summary.title, minutes: Math.max(0, Math.floor((now - created.getTime()) / 60_000)), group: days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : 'Earlier' };
}

export function historyChats(store: HistoryStore): HubChatsPort {
  return {
    source: 'local', read: () => store.view.chats.map(chat => chatOf(chat, systemClock.nowMs())), selectedId: () => store.view.selectedId ?? store.view.chats[0]?.id,
    async select(id) { await write(store, { operation: 'select', conversationId: id, expectedRevision: requireRevision(store, id) }); await refresh(store, id); store.view = { ...store.view, selectedId: id }; changed(store); },
    async create() {
      const id = crypto.randomUUID();
      await write(store, { operation: 'create', conversationId: id, title: 'New chat' });
      await reload(store);
      const created = store.view.chats.find(chat => chat.id === id);
      if (created === undefined) throw Error('HUB_CHAT_UNAVAILABLE');
      return chatOf(created, systemClock.nowMs());
    },
    async rename(id, title) {
      if (!title.trim() || title.trim().length > 200) throw Error('HUB_CHAT_TITLE_INVALID');
      await write(store, { operation: 'rename', conversationId: id, expectedRevision: requireRevision(store, id), title: title.trim() }); await refresh(store, id);
    },
    async remove(id) { await write(store, { operation: 'clear', conversationId: id, expectedRevision: requireRevision(store, id) }); await reload(store); },
  };
}

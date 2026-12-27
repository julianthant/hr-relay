import type { AssistantHistoryView } from '../../../models/dashboard/assistant.js';
import type { AssistantChanges } from '../../../models/dashboard/subscription.js';
import { systemClock } from '../../../rules/time/clock.js';
import type { HubChat, HubChatsPort } from '../shell/hub-shell-model.js';
import { changed, refresh, reload, requireRevision, write, type HistoryStore } from './assistant-history-store.js';
import { createChatTitle } from './assistant-chat-title.js';

const DAY_MS = 86_400_000;

function chatOf({ id, title, createdAt }: AssistantHistoryView['chats'][number], now: number): HubChat {
  const created = new Date(createdAt);
  const days = Math.floor((new Date(now).setHours(0, 0, 0, 0) - new Date(created).setHours(0, 0, 0, 0)) / DAY_MS);
  const minutes = Math.max(0, Math.floor((now - created.getTime()) / 60_000));
  return { id, title, minutes, group: days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : 'Earlier' };
}

type ServedChanges = () => AssistantChanges | undefined;

export async function createChat(store: HistoryStore, served?: ServedChanges): Promise<string> {
  const id = crypto.randomUUID();
  const result = await write(store, { operation: 'create', conversationId: id, title: 'New chat' });
  if (result.state === 'saved' && result.conversationId === id && result.revision === 1) store.titles.set(id, createChatTitle(id, store));
  const changes = served?.();
  await reload(store);
  store.fresh.set(id, { changes });
  return id;
}

export function historyChats(store: HistoryStore, served?: ServedChanges): HubChatsPort {
  const target = (id: string) => {
    const listed = store.view.chats.find(chat => chat.id === id)?.revision ?? 0;
    return { conversationId: id, expectedRevision: Math.max(requireRevision(store, id), listed) };
  };
  const selectedId = () => store.view.selectedId ?? store.view.chats[0]?.id;
  return {
    source: 'local',
    read: () => {
      const now = systemClock.nowMs();
      return store.view.chats.filter(({ id, expiresAt }) => id === selectedId() || Date.parse(expiresAt) > now).map(chat => chatOf(chat, now));
    },
    subscribe(listener) {
      store.listeners.add(listener);
      return () => { store.listeners.delete(listener); };
    },
    version: () => store.view,
    selectedId,
    async select(id) {
      if (store.readOnlyReason === undefined) await write(store, { operation: 'select', ...target(id) });
      else if (!store.view.chats.some(chat => chat.id === id)) throw Error('HUB_CHAT_UNAVAILABLE');
      const loaded = store.conversations.has(id);
      const changes = served?.();
      await refresh(store, id);
      if (!loaded) store.fresh.set(id, { changes });
      store.view = { ...store.view, selectedId: id };
      changed(store);
    },
    async create() {
      const id = await createChat(store, served);
      const created = store.view.chats.find(chat => chat.id === id);
      if (created === undefined) throw Error('HUB_CHAT_UNAVAILABLE');
      return chatOf(created, systemClock.nowMs());
    },
    manualTitle: id => store.titles.get(id)?.revoke(),
    async rename(id, name, revision) {
      store.titles.get(id)?.revoke();
      const title = name.trim();
      if (!title || title.length > 200) throw Error('HUB_CHAT_TITLE_INVALID');
      await write(store, { operation: 'rename', conversationId: id, expectedRevision: revision ?? target(id).expectedRevision, title });
      await refresh(store, id);
    },
    async remove(id) {
      store.titles.get(id)?.revoke();
      await write(store, { operation: 'clear', ...target(id) });
      await reload(store);
    },
  };
}

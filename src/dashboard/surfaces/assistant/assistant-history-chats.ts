import { ASSISTANT_FAILURES, type AssistantHistoryView } from '../../../models/dashboard/assistant.js';
import type { AssistantChanges } from '../../../models/dashboard/subscription.js';
import { systemClock } from '../../../rules/time/clock.js';
import type { AssistantEditPrecondition, HubChat, HubChatsPort } from '../shell/hub-shell-model.js';
import { changed, refresh, reload, requireRevision, write, type HistoryStore } from './assistant-history-store.js';

const DAY_MS = 86_400_000;

function chatOf({ id, title, revision, editToken, createdAt }: AssistantHistoryView['chats'][number], now: number): HubChat {
  const created = new Date(createdAt);
  const days = Math.floor((new Date(now).setHours(0, 0, 0, 0) - new Date(created).setHours(0, 0, 0, 0)) / DAY_MS);
  const minutes = Math.max(0, Math.floor((now - created.getTime()) / 60_000));
  return { id, title, edit: { expectedRevision: revision, expectedEditToken: editToken },
    minutes, group: days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : 'Earlier' };
}

async function editPrecondition(store: HistoryStore, id: string, captured: AssistantEditPrecondition | null | undefined): Promise<AssistantEditPrecondition> {
  if (captured != null) return captured;
  if (captured === undefined) await store.lists;
  const chat = captured === undefined ? store.view.chats.find(row => row.id === id) : undefined;
  if (chat !== undefined) return { expectedRevision: chat.revision, expectedEditToken: chat.editToken };
  await reload(store);
  throw Error(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE, { cause: 'ASSISTANT_CONVERSATION_STALE' });
}

type ServedChanges = () => AssistantChanges | undefined;

export async function createChat(store: HistoryStore, served?: ServedChanges): Promise<string> {
  const id = crypto.randomUUID();
  await write(store, { operation: 'create', conversationId: id, title: 'New chat' });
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
      await refresh(store, id);
      store.view = { ...store.view, selectedId: id };
      changed(store);
    },
    async create() {
      const id = await createChat(store, served);
      const created = store.view.chats.find(chat => chat.id === id);
      if (created === undefined) throw Error('HUB_CHAT_UNAVAILABLE');
      return chatOf(created, systemClock.nowMs());
    },
    async rename(id, name, captured) {
      const title = name.trim();
      if (!title || title.length > 200) throw Error('HUB_CHAT_TITLE_INVALID');
      await write(store, { operation: 'rename', conversationId: id, ...await editPrecondition(store, id, captured), title });
      await refresh(store, id);
    },
    async remove(id, captured) {
      await write(store, { operation: 'clear', conversationId: id, ...await editPrecondition(store, id, captured ?? null) });
      await reload(store);
    },
  };
}

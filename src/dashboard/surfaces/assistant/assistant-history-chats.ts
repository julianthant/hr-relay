import { ASSISTANT_FAILURES, type AssistantHistoryView } from '../../../models/dashboard/assistant.js';
import type { AssistantChanges } from '../../../models/dashboard/subscription.js';
import { systemClock } from '../../../rules/time/clock.js';
import type { HubChat, HubChatsPort } from '../shell/hub-shell-model.js';
import { changed, refresh, reload, requireRevision, write, type HistoryStore } from './assistant-history-store.js';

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
  const created = result.state === 'saved' && result.conversationId === id && result.revision === 1;
  const changes = served?.();
  await reload(store, false, created ? id : undefined);
  store.fresh.set(id, { changes });
  return id;
}

function target(store: HistoryStore, id: string) {
  const listed = store.view.chats.find(chat => chat.id === id)?.revision ?? 0;
  return { conversationId: id, expectedRevision: Math.max(requireRevision(store, id), listed) };
}

async function saveSelection(store: HistoryStore, id: string) {
  if (!store.view.chats.some(chat => chat.id === id)) throw Error('HUB_CHAT_UNAVAILABLE');
  if (store.readOnlyReason !== undefined) return;
  const operation = target(store, id);
  const result = await write(store, { operation: 'select', ...operation });
  if (result.state !== 'saved' || result.conversationId !== id || result.revision !== operation.expectedRevision + 1) throw Error('HUB_CHAT_UNAVAILABLE');
  return result.revision;
}

type Selection = { id: string; navigation: AbortSignal | undefined; visit: AbortSignal | undefined };
type Readback = Promise<number | 'unsent' | undefined>;

async function selectChat(store: HistoryStore, selection: Selection, served: ServedChanges | undefined, previous?: Readback): Readback {
  const { id } = selection;
  const title = store.titles.get(id);
  title?.holdSelection();
  try {
    if (previous) await previous;
    if (selection.visit?.aborted) return 'unsent';
    const revision = await saveSelection(store, id);
    const loaded = store.conversations.has(id);
    const changes = served?.();
    await refresh(store, id);
    store.signal.throwIfAborted();
    if (selection.navigation?.aborted) return revision;
    if (!store.view.chats.some(chat => chat.id === id) || !store.conversations.has(id)) throw Error('HUB_CHAT_UNAVAILABLE');
    if (!loaded) store.fresh.set(id, { changes });
    store.view = { ...store.view, selectedId: id };
    changed(store);
    return revision;
  } catch (error) {
    title?.revoke();
    throw error;
  } finally {
    title?.resumeSelection();
  }
}

function chatSelections(store: HistoryStore, served?: ServedChanges) {
  const pending = new Map<string, Readback>();
  let last: { selection: Selection; ready: Readback } | undefined;
  let editing: { id: string; ready: Readback; expectedRevision: number } | undefined;
  return {
    async select(id: string, navigation?: AbortSignal, visit?: AbortSignal) {
      if (last?.selection.id === id && last.selection.visit === visit) {
        last.selection.navigation = navigation;
        await last.ready;
        return;
      }
      const selection = { id, navigation, visit };
      const ready = selectChat(store, selection, served, last?.ready);
      last = { selection, ready };
      pending.set(id, ready);
      try {
        await ready;
      } finally {
        if (pending.get(id) === ready) pending.delete(id);
        if (last?.ready === ready) last = undefined;
      }
    },
    beginEdit(id: string, rename: boolean) {
      if (rename) store.titles.get(id)?.revoke();
      const ready = pending.get(id);
      editing = ready && { id, ready, expectedRevision: target(store, id).expectedRevision };
    },
    async editTarget(id: string) {
      const edit = editing?.id === id ? editing : undefined;
      const ready = edit?.ready ?? pending.get(id);
      editing = undefined;
      if (!ready) return target(store, id);
      const revision = await ready;
      if (revision === 'unsent' && edit) return { conversationId: id, expectedRevision: edit.expectedRevision };
      const listed = store.view.chats.find(chat => chat.id === id);
      if (revision === undefined || listed?.revision !== revision || store.conversations.get(id)?.revision !== revision) {
        throw Error(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
      }
      return { conversationId: id, expectedRevision: revision };
    },
  };
}

export function historyChats(store: HistoryStore, served?: ServedChanges): HubChatsPort {
  const { select, beginEdit, editTarget } = chatSelections(store, served);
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
    select, beginEdit,
    async create() {
      const id = await createChat(store, served);
      const created = store.view.chats.find(chat => chat.id === id);
      if (created === undefined) throw Error('HUB_CHAT_UNAVAILABLE');
      return chatOf(created, systemClock.nowMs());
    },
    async rename(id, name, revision) {
      store.titles.get(id)?.revoke();
      const title = name.trim();
      if (!title || title.length > 200) throw Error('HUB_CHAT_TITLE_INVALID');
      const expectedRevision = revision ?? (await editTarget(id)).expectedRevision;
      await write(store, { operation: 'rename', conversationId: id, expectedRevision, title });
      await refresh(store, id);
    },
    async remove(id) {
      store.titles.get(id)?.revoke();
      await write(store, { operation: 'clear', ...await editTarget(id) });
      await reload(store);
    },
  };
}

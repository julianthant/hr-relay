import { ASSISTANT_FAILURES, type AssistantHistoryView } from '../../../models/dashboard/assistant.js';
import type { AssistantChanges } from '../../../models/dashboard/subscription.js';
import { systemClock } from '../../../rules/time/clock.js';
import type { HubChat, HubChatsPort } from '../shell/hub-shell-model.js';
import { member } from './assistant-history-authority.js';
import { changed, refresh, reload, requireRevision, write, type HistoryStore } from './assistant-history-store.js';

const DAY_MS = 86_400_000;

function chatOf({ id, title, revision, createdAt }: AssistantHistoryView['chats'][number], now: number): HubChat {
  const created = new Date(createdAt);
  const days = Math.floor((new Date(now).setHours(0, 0, 0, 0) - new Date(created).setHours(0, 0, 0, 0)) / DAY_MS);
  const minutes = Math.max(0, Math.floor((now - created.getTime()) / 60_000));
  return { id, title, revision, minutes, group: days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : 'Earlier' };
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

async function saveSelection(store: HistoryStore, id: string, expectedRevision: number | undefined) {
  if (expectedRevision === undefined || !store.current(id)) throw Error('HUB_CHAT_UNAVAILABLE');
  if (store.readOnlyReason !== undefined) return;
  const result = await write(store, { operation: 'select', conversationId: id, expectedRevision });
  if (result.state !== 'saved') throw Error('HUB_CHAT_UNAVAILABLE');
  return result.revision;
}

type Selection = { id: string; navigation: AbortSignal | undefined; visit: AbortSignal | undefined };
type Readback = Promise<number | 'unsent' | undefined>;
type Pending = { selection: Selection; ready: Readback };

async function priorFailure(previous: Pending, selection: Selection) {
  const [prior] = await Promise.allSettled([previous.ready]);
  if (prior.status === 'rejected' && previous.selection.visit === selection.visit) return prior;
}

function selectionTarget(store: HistoryStore, id: string) {
  if (member(store, id)) return target(store, id).expectedRevision;
}

async function selectChat(store: HistoryStore, selection: Selection, served: ServedChanges | undefined, pending: Pending[]): Readback {
  const { id } = selection;
  const previous = pending.at(-1);
  const expected = selectionTarget(store, id);
  const title = store.titles.get(id);
  title?.holdSelection();
  const failed = previous && await priorFailure(previous, selection);
  try {
    if (selection.visit?.aborted) return 'unsent';
    if (failed) throw failed.reason;
    const consent = previous ? await consentRevision(id, expected, pending, 'select') : expected;
    if (selection.visit?.aborted) return 'unsent';
    const revision = await saveSelection(store, id, consent);
    return await revealSelection(store, selection, revision, served);
  } catch (error) {
    if (!failed) title?.revoke();
    throw error;
  } finally {
    title?.resumeSelection();
  }
}

async function revealSelection(store: HistoryStore, selection: Selection, revision: number | undefined, served?: ServedChanges) {
  const { id } = selection;
  const loaded = store.conversations.has(id);
  const changes = served?.();
  const readback = await refresh(store, id);
  store.signal.throwIfAborted();
  const verified = readback === revision ? revision : undefined;
  if (revision !== undefined && readback === null) throw Error('HUB_CHAT_UNAVAILABLE');
  if (verified === undefined) store.titles.get(id)?.revoke();
  if (selection.navigation?.aborted) return verified;
  if (!store.current(id) || !store.conversations.has(id)) throw Error('HUB_CHAT_UNAVAILABLE');
  if (!loaded) store.fresh.set(id, { changes });
  store.view = { ...store.view, selectedId: id };
  changed(store);
  return verified;
}

function stale(): never {
  throw Error(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE);
}

async function consentRevision(id: string, revision: number | undefined, pending: Pending[], action: 'select' | 'edit') {
  const unavailable = action === 'select' ? 'HUB_CHAT_UNAVAILABLE' : ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE;
  if (revision === undefined) throw Error(unavailable);
  let expected = revision;
  for (const { selection, ready } of pending) {
    const [outcome] = await Promise.allSettled([ready]);
    if (outcome.status === 'rejected') {
      if (action === 'edit' && (selection.id === id || !selection.visit?.aborted)) throw outcome.reason;
      continue;
    }
    const result = outcome.value;
    if (selection.id !== id || result === 'unsent') continue;
    if (result === undefined || result !== expected && result !== expected + 1) throw Error(unavailable);
    expected = result;
  }
  return expected;
}

function beginEdit(store: HistoryStore, { id, revision }: HubChat, pending: Pending[]) {
  return async () => {
    store.titles.get(id)?.revoke();
    if (!member(store, id)) return stale();
    const expected = await consentRevision(id, revision, pending, 'edit');
    store.signal.throwIfAborted();
    if (store.current(id)?.revision !== expected || requireRevision(store, id) > expected) return stale();
    return expected;
  };
}

function chatSelections(store: HistoryStore, served?: ServedChanges) {
  const pending: Pending[] = [];
  return {
    async select(this: void, id: string, navigation?: AbortSignal, visit?: AbortSignal) {
      const last = pending.at(-1);
      if (last?.selection.id === id && last.selection.visit === visit) {
        last.selection.navigation = navigation;
        await last.ready;
        return;
      }
      const selection = { id, navigation, visit };
      const ready = selectChat(store, selection, served, [...pending]);
      pending.push({ selection, ready });
      try {
        await ready;
      } finally {
        pending.shift();
      }
    },
    beginEdit: (chat: HubChat) => beginEdit(store, chat, [...pending]),
  };
}

export function historyChats(store: HistoryStore, served?: ServedChanges): HubChatsPort {
  const { select, beginEdit } = chatSelections(store, served);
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
      const expectedRevision = revision ?? target(store, id).expectedRevision;
      await write(store, { operation: 'rename', conversationId: id, expectedRevision, title });
      await refresh(store, id);
    },
    async remove(id, revision) {
      store.titles.get(id)?.revoke();
      await write(store, { operation: 'clear', conversationId: id, expectedRevision: revision ?? target(store, id).expectedRevision });
      await reload(store);
    },
  };
}

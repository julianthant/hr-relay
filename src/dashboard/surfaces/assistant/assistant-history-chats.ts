import { ASSISTANT_FAILURES, type AssistantHistoryView } from '../../../models/dashboard/assistant.js';
import type { AssistantChanges } from '../../../models/dashboard/subscription.js';
import { systemClock } from '../../../rules/time/clock.js';
import type { ChatEdit, HubChat, HubChatsPort } from '../shell/hub-shell-model.js';
import {
  changed, inTurn, observe, readBack, readServedChat, refresh, reload, reportServed, requireRevision, write, type HistoryStore,
} from './assistant-history-store.js';

const DAY_MS = 86_400_000;

function chatOf({ id, title, revision, createdAt }: AssistantHistoryView['chats'][number], now: number): HubChat {
  const created = new Date(createdAt);
  const days = Math.floor((new Date(now).setHours(0, 0, 0, 0) - new Date(created).setHours(0, 0, 0, 0)) / DAY_MS);
  const minutes = Math.max(0, Math.floor((now - created.getTime()) / 60_000));
  return { id, title, revision, minutes, group: days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : 'Earlier' };
}

type ServedChanges = () => AssistantChanges | undefined;

export async function createChat(store: HistoryStore, served?: ServedChanges, signal = store.signal): Promise<string> {
  const id = crypto.randomUUID();
  await inTurn(store, async () => {
    signal.throwIfAborted();
    await write(store, { operation: 'create', conversationId: id, title: 'New chat' }, signal);
  }, 'selections');
  const changes = served?.();
  await reload(store, false, signal);
  store.fresh.set(id, { changes });
  return id;
}

const listedRevision = ({ chats }: Pick<AssistantHistoryView, 'chats'>, id: string) => chats.find(chat => chat.id === id)?.revision;

function targetOf(store: HistoryStore, id: string, known = 0) {
  const listed = listedRevision(store.view, id) ?? 0;
  return { conversationId: id, expectedRevision: Math.max(requireRevision(store, id), listed, known) };
}

function editTarget(store: HistoryStore, id: string, edit: ChatEdit | undefined) {
  if (edit === undefined) return targetOf(store, id);
  if (edit.expectedRevision === undefined) throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  return { conversationId: id, expectedRevision: edit.expectedRevision };
}

async function saveSelection(store: HistoryStore, unverified: Set<string>, id: string, signal: AbortSignal): Promise<number> {
  const known = unverified.has(id) ? (await readServedChat(store, id, signal)).revision : 0;
  signal.throwIfAborted();
  unverified.add(id);
  const target = targetOf(store, id, known);
  const saved = await write(store, { operation: 'select', ...target }, signal);
  if (saved.state !== 'saved' || saved.conversationId !== id || saved.revision !== target.expectedRevision + 1) {
    throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  }
  return saved.revision;
}

async function selectChat(store: HistoryStore, unverified: Set<string>, id: string, signal: AbortSignal): Promise<void> {
  const writable = store.readOnlyReason === undefined;
  if (!writable && listedRevision(store.view, id) === undefined) throw Error('HUB_CHAT_UNAVAILABLE');
  const saved = writable ? await inTurn(store, () => saveSelection(store, unverified, id, signal), 'selections') : 0;
  const { conversation, list, reported } = await readBack(store, id, signal);
  signal.throwIfAborted();
  const newerReport = store.reported !== reported;
  const latest = newerReport ? store.reported : list;
  const needed = Math.max(saved, listedRevision(list, id) ?? Infinity, listedRevision(store.view, id) ?? Infinity, listedRevision(latest, id) ?? Infinity);
  const stillSelected = list.selectedId === id && latest.selectedId === id;
  if (conversation.id !== id || conversation.revision < needed || writable && !stillSelected || !observe(store, conversation)) {
    throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  }
  store.view = { ...store.view, selectedId: id };
  unverified.delete(id);
  if (!newerReport) reportServed(store, list);
  changed(store);
}

export function historyChats(store: HistoryStore, served?: ServedChanges): HubChatsPort {
  const unverified = new Set<string>();
  const whileChosen = (chosen = store.signal) => AbortSignal.any([store.signal, chosen]);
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
    select: (id, chosen) => selectChat(store, unverified, id, whileChosen(chosen)),
    async create(chosen) {
      const id = await createChat(store, served, whileChosen(chosen));
      const created = store.view.chats.find(chat => chat.id === id);
      if (created === undefined) throw Error('HUB_CHAT_UNAVAILABLE');
      return chatOf(created, systemClock.nowMs());
    },
    async rename(id, name, edit) {
      const title = name.trim();
      if (!title || title.length > 200) throw Error('HUB_CHAT_TITLE_INVALID');
      await write(store, { operation: 'rename', ...editTarget(store, id, edit), title });
      await refresh(store, id);
    },
    async remove(id, edit) {
      await write(store, { operation: 'clear', ...editTarget(store, id, edit) });
      await reload(store);
    },
  };
}

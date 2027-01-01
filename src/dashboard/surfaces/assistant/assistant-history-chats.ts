import { ASSISTANT_FAILURES, type AssistantHistoryView, type AssistantM1ConversationWire } from '../../../models/dashboard/assistant.js';
import type { AssistantChanges } from '../../../models/dashboard/subscription.js';
import { systemClock } from '../../../rules/time/clock.js';
import type { AssistantEditPrecondition, HubChat, HubChatsPort } from '../shell/hub-shell-model.js';
import {
  changed, readBounded, readServedList, refresh, reload, requireRevision, write, type DraftEntry, type HistoryStore,
} from './assistant-history-store.js';

const DAY_MS = 86_400_000;

function chatOf({ id, title, revision, editToken, createdAt }: AssistantHistoryView['chats'][number], now: number): HubChat {
  const created = new Date(createdAt);
  const days = Math.floor((new Date(now).setHours(0, 0, 0, 0) - new Date(created).setHours(0, 0, 0, 0)) / DAY_MS);
  const minutes = Math.max(0, Math.floor((now - created.getTime()) / 60_000));
  return { id, title, edit: { expectedRevision: revision, expectedEditToken: editToken },
    minutes, group: days <= 0 ? 'Today' : days === 1 ? 'Yesterday' : 'Earlier' };
}

const staleEdit = () => Error(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE, { cause: 'ASSISTANT_CONVERSATION_STALE' });
const summaryOf = (store: HistoryStore, id: string) => store.view.chats.find(row => row.id === id);
const editOf = ({ revision, editToken }: AssistantHistoryView['chats'][number]): AssistantEditPrecondition =>
  ({ expectedRevision: revision, expectedEditToken: editToken });

function sameConversation(seen: AssistantM1ConversationWire | undefined, served: AssistantM1ConversationWire | undefined): boolean {
  return seen !== undefined && served !== undefined && seen.id === served.id && seen.revision === served.revision && seen.title === served.title
    && seen.draft === served.draft && seen.composer === served.composer
    && seen.importTotal === served.importTotal && seen.importNotice === served.importNotice
    && JSON.stringify(seen.turnQueue) === JSON.stringify(served.turnQueue) && JSON.stringify(seen.messages) === JSON.stringify(served.messages);
}

async function readEditSummary(store: HistoryStore, original: AssistantHistoryView['chats'][number], revision: number) {
  await store.lists;
  const fresh = (await readServedList(store)).chats.find(row => row.id === original.id);
  if (fresh === undefined || fresh.revision !== revision || fresh.title !== original.title || fresh.createdAt !== original.createdAt) {
    throw staleEdit();
  }
  return fresh;
}

async function verifyEditReadback(store: HistoryStore, id: string, seen: AssistantM1ConversationWire | undefined, revision: number) {
  const stored = await readBounded(store, signal => store.client.assistantConversation(id, signal));
  if (seen?.revision !== revision || !sameConversation(seen, stored)) throw staleEdit();
}

async function captureEdit(store: HistoryStore, chat: HubChat, automatic: boolean): Promise<AssistantEditPrecondition> {
  store.signal.throwIfAborted();
  const { id, title, edit } = chat;
  const selected = store.view.selectedId, original = summaryOf(store, id);
  if (original === undefined || edit === undefined || original.title !== title || original.editToken !== edit.expectedEditToken
    || original.revision !== edit.expectedRevision) throw staleEdit();
  const draft = store.drafts.get(id), latest = draft?.latest;
  const seen = store.conversations.get(id);
  const revision = automatic && seen?.title === title ? seen.revision : original.revision;
  if (draft && !await draft.drain) throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED);
  if (!automatic && draft === undefined) return editOf(original);
  const fresh = await readEditSummary(store, original, revision);
  if (fresh.editToken !== original.editToken) {
    if (draft === undefined && revision === original.revision) throw staleEdit();
    await verifyEditReadback(store, id, seen, revision);
  }
  verifyEditScope(store, { selected, original, fresh, draft, latest, seen });
  return editOf(fresh);
}

type EditScope = Readonly<{
  selected: string | null;
  original: AssistantHistoryView['chats'][number];
  fresh: AssistantHistoryView['chats'][number];
  draft: DraftEntry | undefined;
  latest: DraftEntry['latest'] | undefined;
  seen: AssistantM1ConversationWire | undefined;
}>;

function verifyEditScope(store: HistoryStore, { selected, original, fresh, draft, latest, seen }: EditScope) {
  store.signal.throwIfAborted();
  const id = original.id;
  const current = summaryOf(store, id);
  if (store.view.selectedId !== selected || current?.editToken !== original.editToken && current?.editToken !== fresh.editToken
    || store.drafts.get(id) !== draft || draft?.latest !== latest || draft?.state === 'saving') throw staleEdit();
  if (latest !== undefined && fresh.editToken !== original.editToken && (seen?.draft !== latest.draft || seen.composer !== latest.composer)) {
    throw staleEdit();
  }
  if (seen !== undefined && !sameConversation(seen, store.conversations.get(id))) throw staleEdit();
}

async function editPrecondition(store: HistoryStore, id: string, captured: AssistantEditPrecondition | null | undefined): Promise<AssistantEditPrecondition> {
  if (captured != null) return captured;
  if (captured === undefined) await store.lists;
  const chat = captured === undefined ? store.view.chats.find(row => row.id === id) : undefined;
  if (chat !== undefined) return editOf(chat);
  await reload(store);
  throw staleEdit();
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

function editCapture(store: HistoryStore) {
  const drafts = new WeakMap<AssistantEditPrecondition, DraftEntry | undefined>();
  return {
    prepareEdit: async (chat: HubChat, automatic = false) => {
      const draft = store.drafts.get(chat.id);
      const captured = await captureEdit(store, chat, automatic);
      if (draft !== store.drafts.get(chat.id)) throw staleEdit();
      drafts.set(captured, draft);
      return captured;
    },
    check(id: string, edit: AssistantEditPrecondition) {
      if (drafts.has(edit) && drafts.get(edit) !== store.drafts.get(id)) throw staleEdit();
    },
  };
}

export function historyChats(store: HistoryStore, served?: ServedChanges): HubChatsPort {
  const consent = editCapture(store);
  const target = (id: string) => {
    const listed = store.view.chats.find(chat => chat.id === id)?.revision ?? 0;
    return { conversationId: id, expectedRevision: Math.max(requireRevision(store, id), listed) };
  };
  const selectedId = () => store.view.selectedId ?? store.view.chats[0]?.id;
  return {
    source: 'local', prepareEdit: consent.prepareEdit,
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
      const edit = await editPrecondition(store, id, captured);
      consent.check(id, edit);
      await write(store, { operation: 'rename', conversationId: id, ...edit, title });
      await refresh(store, id);
    },
    async remove(id, captured) {
      const edit = await editPrecondition(store, id, captured ?? null);
      consent.check(id, edit);
      await write(store, { operation: 'clear', conversationId: id, ...edit });
      await reload(store);
    },
  };
}

import {
  ASSISTANT_FAILURES, type AssistantM1ConversationWire, type AssistantHistoryOperation, type AssistantHistoryResult,
  type AssistantHistoryView, type AssistantHistoryWire,
} from '../../../models/dashboard/assistant.js';
import type { AssistantChanges } from '../../../models/dashboard/subscription.js';
import type { AssistantQueries } from '../../client/index.js';
import { readWithDeadline } from '../../client/read-deadline.js';
import { createChatTitle } from './assistant-chat-title.js';
import { createHistoryWatch } from './assistant-history-watch.js';

export type HistoryClient = Required<Pick<AssistantQueries, 'assistantHistory' | 'assistantConversation' | 'assistantHistoryWrite'>>;
export type FreshRead = Readonly<{ changes: AssistantChanges | undefined }>;
export type DraftEntry = { inFlight: boolean; next?: { draft: string; composer: string } };

export interface HistoryStore {
  readonly client: HistoryClient;
  readonly profileId: string;
  readonly signal: AbortSignal;
  readonly readOnlyReason?: string;
  readonly conversations: Map<string, AssistantM1ConversationWire>;
  readonly titles: Map<string, ReturnType<typeof createChatTitle>>;
  readonly drafts: Map<string, DraftEntry>;
  readonly listeners: Set<() => void>;
  readonly watch: ReturnType<typeof createHistoryWatch>;
  readonly fresh: Map<string, FreshRead>;
  served: AssistantHistoryView['chats'];
  current(id: string): AssistantHistoryView['chats'][number] | undefined;
  view: AssistantHistoryView;
  lists: Promise<unknown>;
  needsYou: number;
  notice: string;
  blocked: boolean;
}

export function createHistoryStore(client: HistoryClient, profileId: string, signal: AbortSignal, readOnlyReason?: string): HistoryStore {
  return {
    client, profileId, signal, readOnlyReason, conversations: new Map(), drafts: new Map(), listeners: new Set(), watch: createHistoryWatch(profileId), fresh: new Map(),
    served: [], current(id) {
      const raw = this.served.find(chat => chat.id === id), row = this.view.chats.find(chat => chat.id === id);
      if (!raw || !row || raw.createdAt !== row.createdAt || raw.revision > row.revision) return;
      if (raw.revision !== row.revision || raw.title === row.title) return row;
    },
    titles: new Map(), view: { chats: [], selectedId: null }, lists: Promise.resolve(), needsYou: 0, notice: '', blocked: false,
  };
}

function reconcileTitles(store: HistoryStore, view: AssistantHistoryView) {
  for (const [id, title] of store.titles) {
    if (!view.chats.some(chat => chat.id === id && chat.title === 'New chat')) title.revoke();
  }
}
export function changed(store: HistoryStore): void {
  reconcileTitles(store, store.view);
  for (const listener of store.listeners) listener();
}
export function block(store: HistoryStore, text: string): void {
  store.notice = text;
  store.blocked = true;
}
export function flagNotice(store: HistoryStore, text: string): void {
  store.notice = text;
  changed(store);
}
export const flagUnsaved = (store: HistoryStore) => flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED);
export const flagUnavailable = (store: HistoryStore) => flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);

function reportServed(store: HistoryStore, { needsYou, watchEvents }: AssistantHistoryWire): void {
  store.needsYou = needsYou;
  store.watch.announce(watchEvents);
}

function mergeSummaries(view: AssistantHistoryView, updates: AssistantHistoryView) {
  const byId = new Map(updates.chats.map(chat => [chat.id, chat]));
  return view.chats.map(chat => {
    const update = byId.get(chat.id);
    return update && update.revision > chat.revision ? update : chat;
  });
}

export function publishList(store: HistoryStore, list: AssistantHistoryWire, selectedId: string | null, created?: string): void {
  const chats = mergeSummaries(list, store.view);
  store.view = { ...list, chats, selectedId };
  if (created && chats.some(chat => chat.id === created && chat.revision === 1 && chat.title === 'New chat')) {
    store.titles.set(created, createChatTitle(created, store));
  }
  reportServed(store, list);
}

function checkTarget(store: HistoryStore, operation: AssistantHistoryOperation) {
  if (operation.operation === 'create' || operation.operation === 'import') return;
  const id = operation.conversationId, row = store.current(id);
  if (!row && operation.operation === 'select') throw Error('HUB_CHAT_UNAVAILABLE');
  if (!row || 'expectedRevision' in operation && operation.expectedRevision < Math.max(row.revision, requireRevision(store, id))) {
    throw Error(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE, { cause: 'ASSISTANT_CONVERSATION_STALE' });
  }
}
export async function write(store: HistoryStore, operation: AssistantHistoryOperation): Promise<Extract<AssistantHistoryResult, { state: 'saved' | 'cleared' }>> {
  if (store.readOnlyReason !== undefined) throw Error(store.readOnlyReason);
  store.signal.throwIfAborted();
  checkTarget(store, operation);
  const result = await store.client.assistantHistoryWrite(operation, store.signal);
  store.signal.throwIfAborted();
  if (result.state === 'refused') {
    if (result.code === 'ASSISTANT_CONVERSATION_STALE') await reload(store);
    throw Error(ASSISTANT_FAILURES[result.code], { cause: result.code });
  }
  if (operation.operation === 'select' || operation.operation === 'local') {
    if (result.state === 'saved' && result.conversationId === operation.conversationId && result.revision === operation.expectedRevision + 1) {
      store.titles.get(operation.conversationId)?.advance();
    }
  }
  return result;
}

export function observe(store: HistoryStore, conversation: AssistantM1ConversationWire): boolean {
  const { conversations, view } = store;
  const { id, title, revision } = conversation;
  const listed = view.chats.find(chat => chat.id === id);
  if (listed && listed.revision > revision) return false;
  const known = conversations.get(id);
  if (known !== undefined && (known.revision > revision || (known.turnQueue?.revision ?? 0) > (conversation.turnQueue?.revision ?? 0))) return false;
  conversations.set(id, known !== undefined && store.drafts.get(id)?.inFlight === true
    ? { ...conversation, draft: known.draft, composer: known.composer } : conversation);
  if (listed && (listed.title !== title || listed.revision !== revision)) {
    store.view = { ...view, chats: view.chats.map(chat => chat.id === id ? { ...chat, title, revision } : chat) };
  }
  return true;
}

export const readBounded = <Value>(signal: AbortSignal, read: (signal: AbortSignal) => Promise<Value>): Promise<Value> =>
  readWithDeadline(current => read(AbortSignal.any([signal, current])), 'DASHBOARD_READ_FAILED', undefined, signal);
export async function readServedList(store: HistoryStore, signal = store.signal): Promise<AssistantHistoryWire> {
  const list = await readBounded(signal, current => store.client.assistantHistory(current));
  signal.throwIfAborted();
  store.served = list.chats;
  reconcileTitles(store, list);
  return list;
}

export function inTurn<T>(store: HistoryStore, readList: () => Promise<T>): Promise<T> {
  const next = Promise.allSettled([store.lists]).then(readList);
  store.lists = next;
  return next;
}
export const reload = (store: HistoryStore, all = false, created?: string): Promise<void> => inTurn(store, () => readChats(store, all, created));
async function readChats(store: HistoryStore, all: boolean, created?: string): Promise<void> {
  const { client, signal, conversations } = store;
  signal.throwIfAborted();
  const list = await readServedList(store);
  signal.throwIfAborted();
  const selected = store.view.selectedId;
  const keep = store.readOnlyReason !== undefined && selected !== null && list.chats.some(chat => chat.id === selected);
  publishList(store, list, keep ? selected : list.selectedId, created);
  const open = store.view.selectedId ?? store.view.chats[0]?.id;
  const { chats } = store.view;
  const wanted = chats.filter(({ id, revision }) => all || (id === open || conversations.has(id)) && conversations.get(id)?.revision !== revision);
  const loaded = await Promise.all(wanted.map(({ id }) => readBounded(signal, current => client.assistantConversation(id, current))));
  signal.throwIfAborted();
  for (const id of conversations.keys()) if (!chats.some(chat => chat.id === id)) conversations.delete(id);
  for (const conversation of loaded) observe(store, conversation);
  if (!store.blocked && store.notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE) store.notice = '';
  changed(store);
}

async function readChat(store: HistoryStore, id: string) {
  const conversation = await store.client.assistantConversation(id, store.signal);
  store.signal.throwIfAborted();
  if (conversation.id !== id) throw Error('HUB_CHAT_UNAVAILABLE');
  observe(store, conversation);
  changed(store);
  return conversation;
}

async function readServed(store: HistoryStore) {
  const list = await readServedList(store);
  store.signal.throwIfAborted();
  const previous = store.needsYou, { view } = store;
  const chats = mergeSummaries(view, list);
  if (chats.some((chat, index) => chat !== view.chats[index])) store.view = { ...view, chats };
  reportServed(store, list);
  if (previous !== store.needsYou || store.view !== view) changed(store);
  return list;
}

export async function refresh(store: HistoryStore, id: string, scope: 'chat' | 'all' = 'all') {
  store.signal.throwIfAborted();
  if (scope === 'chat') {
    await readChat(store, id);
    return;
  }
  const [chat, list] = await Promise.all([readChat(store, id), inTurn(store, () => readServed(store))]);
  const row = list.chats.find(item => item.id === id), current = store.current(id);
  if (!row || !current) return null;
  if (row.revision === chat.revision && row.title === chat.title && current.revision === row.revision) return row.revision;
}
export function requireRevision(store: HistoryStore, id: string): number {
  const revision = store.conversations.get(id)?.revision ?? store.view.chats.find(chat => chat.id === id)?.revision;
  if (revision === undefined) throw Error('HUB_CHAT_UNAVAILABLE');
  return revision;
}

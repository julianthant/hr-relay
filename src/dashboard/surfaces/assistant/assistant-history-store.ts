import {
  ASSISTANT_FAILURES, type AssistantM1ConversationWire, type AssistantHistoryOperation, type AssistantHistoryResult,
  type AssistantHistoryView, type AssistantHistoryWire,
} from '../../../models/dashboard/assistant.js';
import type { AssistantChanges } from '../../../models/dashboard/subscription.js';
import type { AssistantQueries } from '../../client/index.js';
import { readWithDeadline } from '../../client/read-deadline.js';
import { assistantNeeds } from '../shell/assistant-launcher-model.js';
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
  readonly drafts: Map<string, DraftEntry>;
  readonly listeners: Set<() => void>;
  readonly watch: ReturnType<typeof createHistoryWatch>;
  readonly fresh: Map<string, FreshRead>;
  view: AssistantHistoryView;
  lists: Promise<unknown>;
  notice: string;
  blocked: boolean;
}

export function createHistoryStore(client: HistoryClient, profileId: string, signal: AbortSignal, readOnlyReason?: string): HistoryStore {
  return {
    client, profileId, signal, readOnlyReason, conversations: new Map(), drafts: new Map(), listeners: new Set(), watch: createHistoryWatch(profileId), fresh: new Map(),
    view: { chats: [], selectedId: null }, lists: Promise.resolve(), notice: '', blocked: false,
  };
}

export function changed(store: HistoryStore): void {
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

export function reportServed(store: HistoryStore, { needsYou, watchEvents }: AssistantHistoryWire): void {
  assistantNeeds.reportProposals(needsYou);
  store.watch.announce(watchEvents);
}

export async function write(
  store: HistoryStore, operation: AssistantHistoryOperation, wanted = store.signal,
): Promise<Extract<AssistantHistoryResult, { state: 'saved' | 'cleared' }>> {
  if (store.readOnlyReason !== undefined) throw Error(store.readOnlyReason);
  store.signal.throwIfAborted();
  const result = await store.client.assistantHistoryWrite(operation, store.signal);
  store.signal.throwIfAborted();
  if (result.state === 'refused') {
    if (result.code === 'ASSISTANT_CONVERSATION_STALE' && !wanted.aborted) await reload(store);
    throw Error(ASSISTANT_FAILURES[result.code], { cause: result.code });
  }
  return result;
}

export function observe(store: HistoryStore, conversation: AssistantM1ConversationWire): boolean {
  const { conversations, view } = store;
  const { id, title, revision } = conversation;
  const known = conversations.get(id);
  if (known !== undefined && (known.revision > revision || (known.turnQueue?.revision ?? 0) > (conversation.turnQueue?.revision ?? 0))) return false;
  conversations.set(id, known !== undefined && store.drafts.get(id)?.inFlight === true
    ? { ...conversation, draft: known.draft, composer: known.composer } : conversation);
  if (view.chats.some(chat => chat.id === id && (chat.title !== title || chat.revision !== revision))) {
    store.view = { ...view, chats: view.chats.map(chat => chat.id === id ? { ...chat, title, revision } : chat) };
  }
  return true;
}

export const readBounded = <Value>({ signal }: Pick<HistoryStore, 'signal'>, read: (signal: AbortSignal) => Promise<Value>): Promise<Value> =>
  readWithDeadline(current => read(AbortSignal.any([signal, current])), 'DASHBOARD_READ_FAILED', undefined, signal);

export const readServedList = (store: HistoryStore, signal = store.signal): Promise<AssistantHistoryWire> =>
  readBounded({ signal }, current => store.client.assistantHistory(current));

export const readServedChat = (store: HistoryStore, id: string, signal: AbortSignal): Promise<AssistantM1ConversationWire> =>
  readBounded({ signal }, current => store.client.assistantConversation(id, current));

export function inTurn<Value>(store: HistoryStore, readList: () => Promise<Value>): Promise<Value> {
  const next = Promise.allSettled([store.lists]).then(readList);
  store.lists = next;
  return next;
}

export const reload = (store: HistoryStore, all = false): Promise<void> => inTurn(store, () => readChats(store, all));

async function readChats(store: HistoryStore, all: boolean): Promise<void> {
  const { signal, conversations } = store;
  signal.throwIfAborted();
  const list = await readServedList(store);
  signal.throwIfAborted();
  const selected = store.view.selectedId;
  store.view = store.readOnlyReason !== undefined && selected !== null && list.chats.some(chat => chat.id === selected) ? { ...list, selectedId: selected } : list;
  reportServed(store, list);
  const open = store.view.selectedId ?? store.view.chats[0]?.id;
  const { chats } = store.view;
  const wanted = chats.filter(({ id, revision }) => all || (id === open || conversations.has(id)) && conversations.get(id)?.revision !== revision);
  const loaded = await Promise.all(wanted.map(({ id }) => readServedChat(store, id, signal)));
  signal.throwIfAborted();
  for (const id of conversations.keys()) if (!chats.some(chat => chat.id === id)) conversations.delete(id);
  for (const conversation of loaded) conversations.set(conversation.id, conversation);
  if (!store.blocked && store.notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE) store.notice = '';
  changed(store);
}

async function readChat(store: HistoryStore, id: string): Promise<void> {
  const conversation = await store.client.assistantConversation(id, store.signal);
  store.signal.throwIfAborted();
  observe(store, conversation);
  changed(store);
}

async function readServed(store: HistoryStore, signal = store.signal): Promise<AssistantHistoryWire> {
  const list = await readServedList(store, signal);
  signal.throwIfAborted();
  reportServed(store, list);
  return list;
}

export const readBack = (store: HistoryStore, id: string, signal: AbortSignal): Promise<[AssistantM1ConversationWire, AssistantHistoryWire]> =>
  Promise.all([readServedChat(store, id, signal), inTurn(store, () => readServed(store, signal))]);

export async function refresh(store: HistoryStore, id: string): Promise<void> {
  store.signal.throwIfAborted();
  await Promise.all([readChat(store, id), inTurn(store, () => readServed(store))]);
}

export function requireRevision(store: HistoryStore, id: string): number {
  const revision = store.conversations.get(id)?.revision ?? store.view.chats.find(chat => chat.id === id)?.revision;
  if (revision === undefined) throw Error('HUB_CHAT_UNAVAILABLE');
  return revision;
}

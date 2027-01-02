import {
  ASSISTANT_FAILURES, type AssistantM1ConversationWire, type AssistantHistoryOperation, type AssistantHistoryResult,
  type AssistantHistoryView, type AssistantHistoryWire,
} from '../../../models/dashboard/assistant.js';
import type { AssistantChanges } from '../../../models/dashboard/subscription.js';
import type { AssistantQueries } from '../../client/index.js';
import { readWithDeadline } from '../../client/read-deadline.js';
import { assistantNeeds } from '../shell/assistant-launcher-model.js';
import type { DraftEntry } from './assistant-history-drafts.js';
import { rememberDetail, rememberSummaries, type ShownEdit } from './assistant-history-edit-evidence.js';
import { createHistoryWatch } from './assistant-history-watch.js';

export type HistoryClient = Required<Pick<AssistantQueries, 'assistantHistory' | 'assistantConversation' | 'assistantHistoryWrite'>>;
export type FreshRead = Readonly<{ changes: AssistantChanges | undefined }>;
export interface HistoryStore {
  readonly client: HistoryClient;
  readonly profileId: string;
  readonly signal: AbortSignal;
  readonly readOnlyReason?: string;
  readonly conversations: Map<string, AssistantM1ConversationWire>;
  readonly drafts: Map<string, DraftEntry>;
  readonly detailVersions: Map<string, number>;
  readonly shownEdits: Map<string, ShownEdit>;
  readonly reconciled: Map<string, AssistantM1ConversationWire>;
  readonly localAnswers: Set<string>;
  detailVersion: number;
  readonly listeners: Set<() => void>;
  readonly watch: ReturnType<typeof createHistoryWatch>;
  readonly fresh: Map<string, FreshRead>;
  view: AssistantHistoryView;
  lists: Promise<unknown>;
  reported: Pick<AssistantHistoryWire, 'chats' | 'selectedId'>;
  selections: Promise<unknown>;
  notice: string;
  blocked: boolean;
}

export function createHistoryStore(client: HistoryClient, profileId: string, signal: AbortSignal, readOnlyReason?: string): HistoryStore {
  return {
    client, profileId, signal, readOnlyReason, conversations: new Map(), drafts: new Map(), listeners: new Set(), watch: createHistoryWatch(profileId), fresh: new Map(),
    detailVersions: new Map(), shownEdits: new Map(), reconciled: new Map(), localAnswers: new Set(), detailVersion: 0,
    view: { chats: [], selectedId: null }, lists: Promise.resolve(), reported: { chats: [], selectedId: null },
    selections: Promise.resolve(), notice: '', blocked: false,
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

export function reportServed(store: HistoryStore, { chats, selectedId, needsYou, watchEvents }: AssistantHistoryWire): void {
  store.reported = { chats, selectedId };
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
    if (result.code === 'ASSISTANT_CONVERSATION_STALE' && operation.operation !== 'rename'
      && operation.operation !== 'clear' && !wanted.aborted) await reload(store, false, wanted);
    throw Error(ASSISTANT_FAILURES[result.code], { cause: result.code });
  }
  return result;
}

export function observe(store: HistoryStore, conversation: AssistantM1ConversationWire, started = store.detailVersion): boolean {
  const { conversations } = store;
  const { id, revision } = conversation;
  const known = conversations.get(id);
  if (known === undefined && !store.view.chats.some(chat => chat.id === id)) return false;
  if (known !== undefined && (known.revision > revision || (known.turnQueue?.revision ?? 0) > (conversation.turnQueue?.revision ?? 0))) return false;
  const draft = store.drafts.get(id);
  const text = draft?.state === 'saving' || draft?.state === 'failed' ? draft.latest
    : started < (store.detailVersions.get(id) ?? 0) ? known : undefined;
  conversations.set(id, text === undefined ? conversation : { ...conversation, draft: text.draft, composer: text.composer });
  return true;
}

const readBounded = <Value>({ signal }: Pick<HistoryStore, 'signal'>, read: (signal: AbortSignal) => Promise<Value>): Promise<Value> =>
  readWithDeadline(current => read(AbortSignal.any([signal, current])), 'DASHBOARD_READ_FAILED', undefined, signal);

export const readServedList = (store: HistoryStore, signal = store.signal): Promise<AssistantHistoryWire> =>
  readBounded({ signal }, current => store.client.assistantHistory(current));

export const readServedChat = (store: HistoryStore, id: string, signal = store.signal): Promise<AssistantM1ConversationWire> =>
  readBounded({ signal }, current => store.client.assistantConversation(id, current));

export function inTurn<Value>(store: HistoryStore, work: () => Promise<Value>, queue: 'lists' | 'selections' = 'lists'): Promise<Value> {
  const next = Promise.allSettled([store[queue]]).then(work);
  store[queue] = next;
  return next;
}

export const reload = (store: HistoryStore, all = false, signal = store.signal): Promise<void> => inTurn(store, () => readChats(store, all, signal));

function selectionAfter({ readOnlyReason, view: { selectedId } }: HistoryStore, list: AssistantHistoryView, before: string | null): string | null {
  const kept = readOnlyReason !== undefined || selectedId !== before;
  return kept && list.chats.some(chat => chat.id === selectedId) ? selectedId : list.selectedId;
}

function newestOf({ chats }: AssistantHistoryView, listed: AssistantHistoryView['chats'][number]): AssistantHistoryView['chats'][number] {
  const shown = chats.find(chat => chat.id === listed.id);
  return shown !== undefined && shown.revision > listed.revision ? shown : listed;
}

export function pruneChats(store: HistoryStore, chats: AssistantHistoryView['chats']): void {
  let removedFailure = false;
  for (const id of new Set([...store.conversations.keys(), ...store.shownEdits.keys()])) {
    if (chats.some(chat => chat.id === id)) continue;
    store.conversations.delete(id);
    removedFailure ||= store.drafts.get(id)?.state === 'failed';
    store.drafts.delete(id);
    store.detailVersions.delete(id);
    store.shownEdits.delete(id);
    store.reconciled.delete(id);
  }
  if (store.blocked) return;
  const failed = [...store.drafts.values()].some(draft => draft.state === 'failed');
  if (store.notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE) {
    store.notice = failed ? ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED : '';
  } else if (removedFailure && !failed && store.notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED) store.notice = '';
}

async function readChats(store: HistoryStore, all: boolean, signal: AbortSignal): Promise<void> {
  const { conversations } = store;
  signal.throwIfAborted();
  const list = await readServedList(store, signal);
  signal.throwIfAborted();
  const { chats } = list, before = store.view.selectedId;
  const open = selectionAfter(store, list, before) ?? chats[0]?.id;
  const wanted = chats.filter(({ id, revision }) => all || (id === open || conversations.has(id)) && conversations.get(id)?.revision !== revision);
  const started = store.detailVersion;
  const loaded = await Promise.all(wanted.map(({ id }) => readServedChat(store, id, signal)));
  signal.throwIfAborted();
  if (loaded.some(({ id, revision }, index) => id !== wanted[index].id || revision < wanted[index].revision)) {
    throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  }
  store.view = { ...list, chats: chats.map(chat => newestOf(store.view, chat)), selectedId: selectionAfter(store, list, before) };
  pruneChats(store, chats);
  rememberSummaries(store);
  for (const conversation of loaded) {
    const row = chats.find(chat => chat.id === conversation.id);
    if (observe(store, conversation, started) && conversations.get(conversation.id) === conversation
      && row !== undefined && store.view.chats.includes(row)) {
      rememberDetail(store, row, conversation, { started });
    }
  }
  reportServed(store, list);
  changed(store);
}

async function readChat(store: HistoryStore, id: string): Promise<void> {
  const started = store.detailVersion;
  const conversation = await readServedChat(store, id);
  store.signal.throwIfAborted();
  if (conversation.id !== id) throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  observe(store, conversation, started);
  changed(store);
}

export async function readBack(store: HistoryStore, id: string, signal: AbortSignal) {
  const started = store.detailVersion;
  const [conversation, snapshot] = await Promise.all([
    readServedChat(store, id, signal),
    inTurn(store, async () => ({ list: await readServedList(store, signal), reported: store.reported })),
  ]);
  return { conversation, started, ...snapshot };
}

export async function refresh(store: HistoryStore, id: string): Promise<void> {
  store.signal.throwIfAborted();
  await Promise.all([readChat(store, id), inTurn(store, async () => {
    const list = await readServedList(store);
    store.signal.throwIfAborted();
    reportServed(store, list);
  })]);
}

export function requireRevision(store: HistoryStore, id: string): number {
  const revision = store.conversations.get(id)?.revision ?? store.view.chats.find(chat => chat.id === id)?.revision;
  if (revision === undefined) throw Error('HUB_CHAT_UNAVAILABLE');
  return revision;
}

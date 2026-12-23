import {
  ASSISTANT_FAILURES, type AssistantM1ConversationWire, type AssistantHistoryOperation, type AssistantHistoryResult,
  type AssistantHistoryView, type AssistantHistoryWire, type AssistantReceipt,
} from '../../../models/dashboard/assistant.js';
import type { AssistantQueries } from '../../client/index.js';
import { assistantNeeds } from '../shell/assistant-launcher-model.js';
import type { AssistantMessage, AssistantState } from './assistant-model.js';
import { createHistoryWatch } from './assistant-history-watch.js';
import { restoredState } from './assistant-transcript-model.js';

export type HistoryClient = Required<Pick<AssistantQueries, 'assistantHistory' | 'assistantConversation' | 'assistantHistoryWrite'>>;
type DraftEntry = { inFlight: boolean; next?: { draft: string; composer: string } };

export interface HistoryStore {
  readonly client: HistoryClient;
  readonly profileId: string;
  readonly signal: AbortSignal;
  readonly readOnlyReason?: string;
  readonly conversations: Map<string, AssistantM1ConversationWire>;
  readonly drafts: Map<string, DraftEntry>;
  readonly listeners: Set<() => void>;
  readonly watch: ReturnType<typeof createHistoryWatch>;
  view: AssistantHistoryView;
  notice: string;
  blocked: boolean;
}

export function createHistoryStore(client: HistoryClient, profileId: string, signal: AbortSignal, readOnlyReason?: string): HistoryStore {
  return {
    client, profileId, signal, readOnlyReason, conversations: new Map(), drafts: new Map(), listeners: new Set(), watch: createHistoryWatch(profileId),
    view: { chats: [], selectedId: null }, notice: '', blocked: false,
  };
}

export function changed(store: HistoryStore): void {
  for (const listener of store.listeners) listener();
}

export function block(store: HistoryStore, text: string): void {
  store.notice = text;
  store.blocked = true;
}

function flagNotice(store: HistoryStore, text: string): void {
  store.notice = text;
  changed(store);
}

const flagUnsaved = (store: HistoryStore) => flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED);
const flagUnavailable = (store: HistoryStore) => flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);

function reportServed(store: HistoryStore, { needsYou, watchEvents }: AssistantHistoryWire): void {
  assistantNeeds.reportProposals(needsYou);
  store.watch.announce(watchEvents);
}

export async function write(store: HistoryStore, operation: AssistantHistoryOperation): Promise<Extract<AssistantHistoryResult, { state: 'saved' | 'cleared' }>> {
  if (store.readOnlyReason !== undefined) throw Error(store.readOnlyReason);
  store.signal.throwIfAborted();
  const result = await store.client.assistantHistoryWrite(operation, store.signal);
  store.signal.throwIfAborted();
  if (result.state === 'refused') {
    if (result.code === 'ASSISTANT_CONVERSATION_STALE') await reload(store);
    throw Error(ASSISTANT_FAILURES[result.code]);
  }
  return result;
}

function observe(store: HistoryStore, conversation: AssistantM1ConversationWire): boolean {
  const { conversations, view } = store;
  const { id, title, revision } = conversation;
  const known = conversations.get(id);
  if (known !== undefined && (known.revision > revision || (known.turnQueue?.revision ?? 0) > (conversation.turnQueue?.revision ?? 0))) return false;
  conversations.set(id, known !== undefined && store.drafts.get(id)?.inFlight === true
    ? { ...conversation, draft: known.draft, composer: known.composer } : conversation);
  store.view = { ...view, chats: view.chats.map(chat => chat.id === id ? { ...chat, title, revision } : chat) };
  return true;
}

export async function reload(store: HistoryStore, all = false): Promise<void> {
  const { client, signal, conversations } = store;
  signal.throwIfAborted();
  const list = await client.assistantHistory(signal);
  signal.throwIfAborted();
  const selected = store.view.selectedId;
  store.view = store.readOnlyReason !== undefined && selected !== null && list.chats.some(chat => chat.id === selected) ? { ...list, selectedId: selected } : list;
  reportServed(store, list);
  const open = store.view.selectedId ?? store.view.chats[0]?.id;
  const wanted = store.view.chats.filter(({ id }) => all || id === open || conversations.has(id));
  const loaded = await Promise.all(wanted.map(({ id }) => client.assistantConversation(id, signal)));
  signal.throwIfAborted();
  conversations.clear();
  for (const conversation of loaded) conversations.set(conversation.id, conversation);
  if (!store.blocked && store.notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE) store.notice = '';
  changed(store);
}

export async function refresh(store: HistoryStore, id: string): Promise<void> {
  const { client, signal } = store;
  signal.throwIfAborted();
  const [conversation, list] = await Promise.all([client.assistantConversation(id, signal), client.assistantHistory(signal)]);
  signal.throwIfAborted();
  reportServed(store, list);
  observe(store, conversation);
  changed(store);
}

export function requireRevision(store: HistoryStore, id: string): number {
  const revision = store.conversations.get(id)?.revision ?? store.view.chats.find(chat => chat.id === id)?.revision;
  if (revision === undefined) throw Error('HUB_CHAT_UNAVAILABLE');
  return revision;
}

async function flushDraft(store: HistoryStore, id: string, entry: DraftEntry): Promise<void> {
  entry.inFlight = true;
  try {
    while (entry.next !== undefined) {
      const next = entry.next;
      entry.next = undefined;
      await write(store, { operation: 'draft', conversationId: id, ...next });
    }
    if (store.notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED && !store.blocked) flagNotice(store, '');
  } catch { flagUnsaved(store); }
  finally { entry.inFlight = false; }
}

function saveDraft(store: HistoryStore, id: string, draft: string, composer: string): void {
  const { blocked, conversations, drafts } = store;
  const conversation = conversations.get(id);
  if (store.readOnlyReason !== undefined || blocked || conversation === undefined || conversation.draft === draft && conversation.composer === composer) return;
  conversations.set(id, { ...conversation, draft, composer });
  const entry = drafts.get(id) ?? { inFlight: false };
  entry.next = { draft, composer };
  drafts.set(id, entry);
  if (!entry.inFlight) void flushDraft(store, id, entry);
}

function replyIdOf(rows: AssistantM1ConversationWire['messages'], turn: AssistantM1ConversationWire['messages'][number]): string | undefined {
  if (turn.delivery === 'answered') return rows.find(row => row.ordinal > turn.ordinal && (row.kind === 'answer' || row.kind === 'proposal'))?.id;
  return `${turn.id}-${turn.delivery === 'refused' ? 'refused' : turn.delivery === 'delivery-unknown' ? 'unknown' : 'sending'}`;
}

async function outcome(store: HistoryStore, id: string, messageId: string): Promise<AssistantMessage | undefined> {
  await refresh(store, id);
  const conversation = store.conversations.get(id);
  const turn = conversation?.messages.find(row => row.id === messageId && row.kind === 'turn');
  if (conversation === undefined || turn === undefined) return undefined;
  const reply = replyIdOf(conversation.messages, turn);
  return restoredState(conversation)?.messages.find(message => message.id === reply);
}

function receipt(store: HistoryStore, { conversationId, revision }: AssistantReceipt): void {
  const { conversations } = store;
  const conversation = conversations.get(conversationId);
  if (conversation !== undefined && revision > conversation.revision) conversations.set(conversationId, { ...conversation, revision });
  void refresh(store, conversationId).catch(() => { flagUnavailable(store); });
}

async function local(store: HistoryStore, id: string, text: string): Promise<void> {
  try {
    await write(store, { operation: 'local', conversationId: id, expectedRevision: requireRevision(store, id), messageId: crypto.randomUUID(), text });
    await refresh(store, id);
  } catch { flagUnsaved(store); }
}

export function historyApi(store: HistoryStore) {
  const { conversations, listeners, profileId } = store;
  return {
    profileId, notice: () => store.notice, blocked: () => store.blocked,
    subscribe(this: void, listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    has: (id: string) => conversations.has(id),
    onWatch: store.watch.onWatch,
    poll: async () => {
      try { await reload(store); } catch { flagUnavailable(store); }
    },
    read: (id: string) => {
      const conversation = conversations.get(id);
      return conversation && restoredState(conversation);
    },
    revision: (id: string) => requireRevision(store, id),
    observe: (conversation: AssistantM1ConversationWire) => observe(store, conversation),
    refresh: (id: string) => refresh(store, id),
    receipt: (served: AssistantReceipt) => receipt(store, served),
    outcome: (id: string, messageId: string) => outcome(store, id, messageId),
    local: (id: string, text: string) => local(store, id, text),
    retain: (id: string, state: AssistantState) => saveDraft(store, id, state.draft, conversations.get(id)?.composer ?? ''),
    draft: (id: string) => ({
      read: () => conversations.get(id)?.composer ?? '',
      retain: (text: string) => saveDraft(store, id, conversations.get(id)?.draft ?? '', text),
    }),
    unsaved: () => flagUnsaved(store),
  };
}

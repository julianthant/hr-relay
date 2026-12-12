import { z } from 'zod';
import {
  ASSISTANT_FAILURES, type AssistantM1ConversationWire, type AssistantHistoryOperation, type AssistantHistoryResult,
  type AssistantRunWatchEvent, type AssistantHistoryView, type AssistantReceipt,
} from '../../../models/dashboard/assistant.js';
import type { AssistantQueries } from '../../client/index.js';
import { assistantNeeds } from '../shell/assistant-launcher-model.js';
import type { AssistantMessage, AssistantState } from './assistant-model.js';
import { restoredState } from './assistant-transcript-model.js';

const WATCH_SEEN_KEY = 'relay-assistant-watch-seen:';

export type HistoryClient = Required<Pick<AssistantQueries, 'assistantHistory' | 'assistantConversation' | 'assistantHistoryWrite'>>;
type WatchReceiver = (events: readonly AssistantRunWatchEvent[]) => void;
type DraftEntry = { inFlight: boolean; next?: { draft: string; composer: string } };

export interface HistoryStore {
  readonly client: HistoryClient;
  readonly profileId: string;
  readonly signal: AbortSignal;
  readonly conversations: Map<string, AssistantM1ConversationWire>;
  readonly drafts: Map<string, DraftEntry>;
  readonly listeners: Set<() => void>;
  readonly seenKey: string;
  view: AssistantHistoryView;
  notice: string;
  blocked: boolean;
  seen?: Set<string>;
  fresh: AssistantRunWatchEvent[];
  watcher?: WatchReceiver;
}

function readSeen(seenKey: string): Set<string> | undefined {
  try {
    const stored = localStorage.getItem(seenKey);
    return stored === null ? undefined : new Set(z.array(z.string()).parse(JSON.parse(stored)));
  } catch { return undefined; }
}

function saveSeen(seenKey: string, seen: ReadonlySet<string>): boolean {
  try { localStorage.setItem(seenKey, JSON.stringify([...seen])); return true; } catch { return false; }
}

export function createHistoryStore(client: HistoryClient, profileId: string, signal: AbortSignal): HistoryStore {
  const seenKey = WATCH_SEEN_KEY + profileId;
  return { client, profileId, signal, conversations: new Map(), drafts: new Map(), listeners: new Set(), seenKey,
    view: { chats: [], selectedId: null }, notice: '', blocked: false, seen: readSeen(seenKey), fresh: [] };
}

export function changed(store: HistoryStore): void {
  for (const listener of store.listeners) listener();
}

export function block(store: HistoryStore, text: string): void {
  store.notice = text; store.blocked = true;
}

function flagNotice(store: HistoryStore, text: string): void {
  store.notice = text; changed(store);
}

function deliverFresh(store: HistoryStore, receive: WatchReceiver): void {
  const batch = store.fresh; store.fresh = []; receive(batch);
}

function announce(store: HistoryStore, events: readonly AssistantRunWatchEvent[] = []): void {
  const shown = store.seen;
  if (shown !== undefined) store.fresh.push(...events.filter(event => !shown.has(event.id) && !store.fresh.some(held => held.id === event.id)));
  store.seen = new Set(events.map(event => event.id));
  saveSeen(store.seenKey, store.seen);
  if (store.watcher !== undefined && store.fresh.length > 0) deliverFresh(store, store.watcher);
}

export async function write(store: HistoryStore, operation: AssistantHistoryOperation): Promise<Extract<AssistantHistoryResult, { state: 'saved' | 'cleared' }>> {
  const result = await store.client.assistantHistoryWrite(operation, store.signal);
  if (result.state === 'refused') {
    if (result.code === 'ASSISTANT_CONVERSATION_STALE') await reload(store);
    throw Error(ASSISTANT_FAILURES[result.code]);
  }
  return result;
}

function observe(store: HistoryStore, conversation: AssistantM1ConversationWire): boolean {
  const { id, title, revision } = conversation, known = store.conversations.get(id);
  if (known !== undefined && (known.revision > revision || (known.turnQueue?.revision ?? 0) > (conversation.turnQueue?.revision ?? 0))) return false;
  store.conversations.set(id, known !== undefined && store.drafts.get(id)?.inFlight === true ? { ...conversation, draft: known.draft, composer: known.composer } : conversation);
  store.view = { ...store.view, chats: store.view.chats.map(chat => chat.id === id ? { ...chat, title, revision } : chat) };
  return true;
}

export async function reload(store: HistoryStore, all = false): Promise<void> {
  const { client, signal, conversations } = store;
  const list = await client.assistantHistory(signal);
  store.view = list; assistantNeeds.reportProposals(list.needsYou); announce(store, list.watchEvents);
  const open = store.view.selectedId ?? store.view.chats[0]?.id;
  const loaded = await Promise.all(store.view.chats.filter(chat => all || chat.id === open || conversations.has(chat.id)).map(chat => client.assistantConversation(chat.id, signal)));
  conversations.clear(); for (const conversation of loaded) conversations.set(conversation.id, conversation);
  changed(store);
}

export async function refresh(store: HistoryStore, id: string): Promise<void> {
  const [conversation, list] = await Promise.all([store.client.assistantConversation(id, store.signal), store.client.assistantHistory(store.signal)]);
  assistantNeeds.reportProposals(list.needsYou); announce(store, list.watchEvents);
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
    while (entry.next !== undefined) { const next = entry.next; entry.next = undefined; await write(store, { operation: 'draft', conversationId: id, ...next }); }
    if (store.notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED && !store.blocked) flagNotice(store, '');
  } catch { flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED); }
  finally { entry.inFlight = false; }
}

function saveDraft(store: HistoryStore, id: string, draft: string, composer: string): void {
  const conversation = store.conversations.get(id);
  if (store.blocked || conversation === undefined || conversation.draft === draft && conversation.composer === composer) return;
  store.conversations.set(id, { ...conversation, draft, composer });
  const entry = store.drafts.get(id) ?? { inFlight: false }; entry.next = { draft, composer }; store.drafts.set(id, entry);
  if (!entry.inFlight) void flushDraft(store, id, entry);
}

function replyIdOf(rows: AssistantM1ConversationWire['messages'], turn: AssistantM1ConversationWire['messages'][number]): string | undefined {
  if (turn.delivery === 'answered') return rows.find(row => row.ordinal > turn.ordinal && (row.kind === 'answer' || row.kind === 'proposal'))?.id;
  return `${turn.id}-${turn.delivery === 'refused' ? 'refused' : turn.delivery === 'delivery-unknown' ? 'unknown' : 'sending'}`;
}

async function outcome(store: HistoryStore, id: string, messageId: string): Promise<AssistantMessage | undefined> {
  await refresh(store, id);
  const conversation = store.conversations.get(id), rows = conversation?.messages ?? [], turn = rows.find(row => row.id === messageId && row.kind === 'turn');
  if (conversation === undefined || turn === undefined) return undefined;
  const reply = replyIdOf(rows, turn);
  return restoredState(conversation)?.messages.find(message => message.id === reply);
}

function onWatch(store: HistoryStore, receive: WatchReceiver): () => void {
  store.watcher = receive;
  if (store.fresh.length > 0) deliverFresh(store, receive);
  return () => { if (store.watcher === receive) store.watcher = undefined; };
}

function receipt(store: HistoryStore, served: AssistantReceipt): void {
  const conversation = store.conversations.get(served.conversationId);
  if (conversation !== undefined && served.revision > conversation.revision) store.conversations.set(served.conversationId, { ...conversation, revision: served.revision });
  void refresh(store, served.conversationId).catch(() => { flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE); });
}

async function local(store: HistoryStore, id: string, text: string): Promise<void> {
  try { await write(store, { operation: 'local', conversationId: id, expectedRevision: requireRevision(store, id), messageId: crypto.randomUUID(), text }); await refresh(store, id); }
  catch { flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED); }
}

export function historyApi(store: HistoryStore) {
  const { conversations } = store;
  return {
    profileId: store.profileId, notice: () => store.notice, blocked: () => store.blocked,
    subscribe(this: void, listener: () => void) { store.listeners.add(listener); return () => { store.listeners.delete(listener); }; },
    has: (id: string) => conversations.has(id),
    onWatch: (receive: WatchReceiver) => onWatch(store, receive),
    poll: async () => { try { await reload(store); } catch { flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE); } },
    read: (id: string) => { const conversation = conversations.get(id); return conversation === undefined ? undefined : restoredState(conversation); },
    revision: (id: string) => requireRevision(store, id),
    observe: (conversation: AssistantM1ConversationWire) => observe(store, conversation),
    refresh: (id: string) => refresh(store, id),
    receipt: (served: AssistantReceipt) => receipt(store, served),
    outcome: (id: string, messageId: string) => outcome(store, id, messageId),
    local: (id: string, text: string) => local(store, id, text),
    retain(id: string, state: AssistantState) { saveDraft(store, id, state.draft, conversations.get(id)?.composer ?? ''); },
    draft(id: string) { return { read: () => conversations.get(id)?.composer ?? '', retain(text: string) { saveDraft(store, id, conversations.get(id)?.draft ?? '', text); } }; },
    unsaved() { flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED); },
  };
}

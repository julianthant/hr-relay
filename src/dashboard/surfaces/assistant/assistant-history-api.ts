import { ASSISTANT_FAILURES, type AssistantM1ConversationWire, type AssistantReceipt } from '../../../models/dashboard/assistant.js';
import {
  changed, flagNotice, flagUnavailable, flagUnsaved, inTurn, observe, readBounded, readServedList, refresh, reportServed, requireRevision, write, type DraftEntry, type HistoryStore,
} from './assistant-history-store.js';
import type { AssistantMessage, AssistantState } from './assistant-model.js';
import { restoredState } from './assistant-transcript-model.js';

async function followList(store: HistoryStore, signal: AbortSignal): Promise<void> {
  const { client, conversations } = store;
  signal.throwIfAborted();
  const list = await readServedList(store, signal);
  signal.throwIfAborted();
  const listed = new Set<string | null>(list.chats.map(chat => chat.id));
  const kept = store.view.selectedId;
  const selectedId = listed.has(kept) ? kept : list.selectedId ?? list.chats[0]?.id ?? null;
  const missing = selectedId === null || conversations.has(selectedId) ? undefined
    : await readBounded(signal, current => client.assistantConversation(selectedId, current));
  signal.throwIfAborted();
  reportServed(store, list);
  if (missing !== undefined) conversations.set(missing.id, missing);
  for (const id of conversations.keys()) if (!listed.has(id)) conversations.delete(id);
  store.view = { ...list, selectedId: listed.has(store.view.selectedId) ? store.view.selectedId : selectedId };
  if (store.notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE && !store.blocked) store.notice = '';
  changed(store);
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
  if (turn.delivery === 'answered') return rows.find(row => row.ordinal > turn.ordinal && (row.kind === 'answer' || row.kind === 'proposal')
    && row.payload.recording.kind === 'reply' && row.payload.recording.acceptedMessageId === turn.id)?.id;
  if (turn.delivery === 'refused') return `${turn.id}-refused`;
  if (turn.delivery === 'delivery-unknown') return `${turn.id}-unknown`;
  return undefined;
}

function observedOutcome(store: HistoryStore, id: string, messageId: string): AssistantMessage | undefined {
  store.signal.throwIfAborted();
  const conversation = store.conversations.get(id);
  const turn = conversation?.messages.find(row => row.id === messageId && row.kind === 'turn');
  if (conversation === undefined || turn === undefined) return undefined;
  const reply = replyIdOf(conversation.messages, turn);
  return restoredState(conversation)?.messages.find(message => message.id === reply);
}

async function outcome(store: HistoryStore, id: string, messageId: string): Promise<AssistantMessage | undefined> {
  const known = observedOutcome(store, id, messageId);
  if (known) return known;
  await refresh(store, id, 'chat');
  return observedOutcome(store, id, messageId);
}

function receipt(store: HistoryStore, { conversationId, revision }: AssistantReceipt, refreshNow = true): void {
  const { conversations } = store;
  const conversation = conversations.get(conversationId);
  if (conversation !== undefined && revision > conversation.revision) conversations.set(conversationId, { ...conversation, revision });
  if (refreshNow) void refresh(store, conversationId).catch(() => { flagUnavailable(store); });
}

async function local(store: HistoryStore, id: string, text: string): Promise<void> {
  try {
    await write(store, { operation: 'local', conversationId: id, expectedRevision: requireRevision(store, id), messageId: crypto.randomUUID(), text });
    await refresh(store, id);
  } catch { flagUnsaved(store); }
}

export const LIST_READ = 'list';

export function historyApi(store: HistoryStore) {
  const { conversations, listeners, profileId } = store;
  return {
    title: (id: string) => store.titles.get(id),
    profileId, needsYou: () => store.needsYou, notice: () => store.notice, blocked: () => store.blocked,
    subscribe(this: void, listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    has: (id: string) => !store.signal.aborted && conversations.has(id),
    onWatch: store.watch.onWatch,
    takeFresh: (id: string = LIST_READ) => {
      const read = store.fresh.get(id);
      store.fresh.delete(id);
      return read;
    },
    poll: async (reader?: AbortSignal): Promise<true> => {
      const signal = reader ? AbortSignal.any([store.signal, reader]) : store.signal;
      try {
        await inTurn(store, () => followList(store, signal));
        return true;
      } catch (cause) {
        if (!signal.aborted) flagUnavailable(store);
        throw cause;
      }
    },
    read: (id: string) => {
      const conversation = conversations.get(id);
      return conversation && restoredState(conversation);
    },
    revision: (id: string) => requireRevision(store, id),
    observe: (conversation: AssistantM1ConversationWire) => observe(store, conversation),
    refresh: (id: string) => refresh(store, id),
    receipt: (served: AssistantReceipt, refreshNow?: boolean) => receipt(store, served, refreshNow),
    sending: (id: string, messageId: string) => conversations.get(id)?.messages.some(row => row.kind === 'turn' && row.id === messageId && row.delivery === 'sending') === true,
    observedOutcome: (id: string, messageId: string) => observedOutcome(store, id, messageId),
    outcome: (id: string, messageId: string) => outcome(store, id, messageId),
    local: (id: string, text: string) => local(store, id, text),
    retain: (id: string, state: AssistantState) => saveDraft(store, id, state.draft, conversations.get(id)?.composer ?? ''),
    draft: (id: string) => ({
      read: () => conversations.get(id)?.composer ?? '',
      retain: (text: string, settled = false) => saveDraft(store, id, settled ? conversations.get(id)?.draft ?? '' : text, text),
    }),
    unsaved: () => flagUnsaved(store),
  };
}

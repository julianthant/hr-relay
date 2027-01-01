import { ASSISTANT_FAILURES, type AssistantM1ConversationWire, type AssistantReceipt } from '../../../models/dashboard/assistant.js';
import {
  changed, flagNotice, inTurn, observe, readBounded, readServedList, refresh, reportServed, requireRevision, write, type DraftEntry, type HistoryStore,
} from './assistant-history-store.js';
import type { AssistantMessage, AssistantState } from './assistant-model.js';
import { restoredState } from './assistant-transcript-model.js';

const flagUnsaved = (store: HistoryStore) => flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED);
const flagUnavailable = (store: HistoryStore) => flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);

async function followList(store: HistoryStore): Promise<void> {
  const { client, signal, conversations } = store;
  signal.throwIfAborted();
  const list = await readServedList(store);
  const listed = (id: string | null) => list.chats.some(chat => chat.id === id);
  const kept = store.view.selectedId;
  const selectedId = listed(kept) ? kept : list.selectedId ?? list.chats[0]?.id ?? null;
  const missing = selectedId === null || conversations.has(selectedId) ? undefined
    : await readBounded(store, current => client.assistantConversation(selectedId, current));
  signal.throwIfAborted();
  reportServed(store, list);
  if (missing !== undefined) conversations.set(missing.id, missing);
  for (const id of conversations.keys()) if (!listed(id)) conversations.delete(id);
  store.view = { ...list, selectedId: listed(store.view.selectedId) ? store.view.selectedId : selectedId };
  if (store.notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE && !store.blocked) store.notice = '';
  changed(store);
}

async function flushDraft(store: HistoryStore, id: string, entry: DraftEntry): Promise<boolean> {
  try {
    while (entry.next !== undefined) {
      const next = entry.next;
      entry.next = undefined;
      const result = await write(store, { operation: 'draft', conversationId: id, ...next });
      if (result.state !== 'saved' || result.conversationId !== id) throw Error('ASSISTANT_HISTORY_UNSAVED');
    }
    entry.state = 'saved';
    if (store.notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED && !store.blocked
      && ![...store.drafts.values()].some(draft => draft.state === 'failed')) flagNotice(store, '');
    return true;
  } catch {
    entry.state = 'failed';
    entry.next = undefined;
    flagUnsaved(store);
    return false;
  }
}

function saveDraft(store: HistoryStore, id: string, draft: string, composer: string): void {
  const { blocked, conversations, drafts } = store;
  const conversation = conversations.get(id);
  if (store.readOnlyReason !== undefined || blocked || conversation === undefined || conversation.draft === draft && conversation.composer === composer) return;
  conversations.set(id, { ...conversation, draft, composer });
  const latest = { draft, composer };
  const saving = drafts.get(id);
  if (saving?.state === 'saving') {
    saving.latest = saving.next = latest;
    return;
  }
  const entry: DraftEntry = { latest, next: latest, state: 'saving', drain: Promise.resolve().then(() => flushDraft(store, id, entry)) };
  drafts.set(id, entry);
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

export const LIST_READ = 'list';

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
    takeFresh: (id: string = LIST_READ) => {
      const read = store.fresh.get(id);
      store.fresh.delete(id);
      return read;
    },
    poll: async (): Promise<true> => {
      try {
        await inTurn(store, () => followList(store));
        return true;
      } catch (cause) {
        if (!store.signal.aborted) flagUnavailable(store);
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
    receipt: (served: AssistantReceipt) => receipt(store, served),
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

import { ASSISTANT_FAILURES, type AssistantM1ConversationWire, type AssistantReceipt } from '../../../models/dashboard/assistant.js';
import {
  changed, flagNotice, inTurn, observe, pruneChats, readServedChat, readServedList, refresh, reportServed, requireRevision, write, type HistoryStore,
} from './assistant-history-store.js';
import { flagUnsaved, saveDraft } from './assistant-history-drafts.js';
import { rememberAnswer, rememberDetail, rememberSummaries, rememberTurn } from './assistant-history-edit-evidence.js';
import type { AssistantMessage, AssistantState } from './assistant-model.js';
import { restoredState } from './assistant-transcript-model.js';

const flagUnavailable = (store: HistoryStore) => flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);

async function followList(store: HistoryStore): Promise<void> {
  const { signal, conversations } = store;
  signal.throwIfAborted();
  const list = await readServedList(store);
  const listed = (id: string | null) => list.chats.some(chat => chat.id === id);
  const kept = store.view.selectedId;
  const selectedId = listed(kept) ? kept : list.selectedId ?? list.chats[0]?.id ?? null;
  const started = store.detailVersion;
  const missing = selectedId === null || conversations.has(selectedId) ? undefined
    : await readServedChat(store, selectedId);
  if (missing !== undefined && missing.id !== selectedId) throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
  signal.throwIfAborted();
  reportServed(store, list);
  pruneChats(store, list.chats);
  store.view = { ...list, selectedId: listed(store.view.selectedId) ? store.view.selectedId : selectedId };
  rememberSummaries(store);
  if (missing !== undefined && !conversations.has(missing.id)) {
    conversations.set(missing.id, missing);
    rememberDetail(store, list.chats.find(row => row.id === missing.id), missing, { started });
  }
  changed(store);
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
    const messageId = crypto.randomUUID(), expectedRevision = requireRevision(store, id);
    const saved = await write(store, { operation: 'local', conversationId: id, expectedRevision, messageId, text });
    const confirmed = saved.state === 'saved' && saved.conversationId === id && saved.revision === expectedRevision + 1;
    if (confirmed) store.localAnswers.add(messageId);
    await refresh(store, id);
    if (confirmed) rememberAnswer(store, messageId, saved);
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
    displayedTurn: (view: AssistantM1ConversationWire, origins: ReadonlyMap<string, unknown>) => rememberTurn(store, store.conversations.get(view.id) ?? view, origins),
    detailVersion: () => store.detailVersion,
    reconciled: (id: string) => store.reconciled.get(id),
    observe: (conversation: AssistantM1ConversationWire, started?: number) => observe(store, conversation, started),
    refresh: (id: string) => refresh(store, id),
    receipt: (served: AssistantReceipt) => receipt(store, served),
    outcome: (id: string, messageId: string) => outcome(store, id, messageId),
    local: (id: string, text: string) => local(store, id, text),
    retain: (id: string, state: AssistantState) => saveDraft(store, id, state.draft, conversations.get(id)?.composer ?? ''),
    draft: (id: string) => ({
      read: () => conversations.get(id)?.composer ?? '',
      reconciled: () => store.reconciled.get(id),
      retain: (text: string, settled = false) => saveDraft(store, id, settled ? conversations.get(id)?.draft ?? '' : text, text),
    }),
    unsaved: () => flagUnsaved(store),
  };
}

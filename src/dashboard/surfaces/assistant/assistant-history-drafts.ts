import { ASSISTANT_FAILURES, type AssistantM1ConversationWire } from '../../../models/dashboard/assistant.js';
import { flagNotice, readServedChat, write, type HistoryStore } from './assistant-history-store.js';

type DraftText = Readonly<{ draft: string; composer: string }>;
export type DraftEntry = {
  previous: DraftText;
  attempted?: DraftText;
  conflict?: DraftText;
  latest: DraftText;
  next: DraftText | undefined;
  drain: Promise<boolean>;
  state: 'saving' | 'saved' | 'failed';
  acknowledged?: DraftText & { revision: number };
};

const hasFailedDraft = (store: HistoryStore) => [...store.drafts.values()].some(draft => draft.state === 'failed');

export const flagUnsaved = (store: HistoryStore) => flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED);

function markSaved(store: HistoryStore, entry: DraftEntry): void {
  entry.state = 'saved';
  if (store.notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED && !hasFailedDraft(store) && !store.blocked) flagNotice(store, '');
}

const sameText = (a: DraftText | undefined, b: DraftText) => a?.draft === b.draft && a.composer === b.composer;

export function reviewFailure(store: HistoryStore, entry: DraftEntry, detail: DraftText & { revision: number }): void {
  delete entry.conflict;
  if (entry.attempted !== undefined && sameText(entry.attempted, detail)) {
    entry.previous = entry.attempted;
    if (sameText(entry.latest, detail)) {
      entry.acknowledged = { ...entry.latest, revision: detail.revision };
      entry.drain = Promise.resolve(true);
      markSaved(store, entry);
    }
  } else if (!sameText(entry.previous, detail)) entry.conflict = { draft: detail.draft, composer: detail.composer };
}

export function restoreSelection(store: HistoryStore, entry: DraftEntry | undefined, detail: AssistantM1ConversationWire): void {
  if (entry?.state === 'failed') {
    if (entry.conflict === undefined) return;
    if (!sameText(entry.attempted, entry.latest) && !sameText(entry.conflict, detail)) return;
    store.conversations.set(detail.id, detail);
    store.detailVersions.set(detail.id, ++store.detailVersion);
    delete entry.attempted;
    delete entry.conflict;
    entry.drain = Promise.resolve(true);
  } else if (store.conversations.get(detail.id) !== detail) {
    return;
  }
  if (entry !== undefined && (entry.state === 'failed' || !sameText(entry.previous, detail))) {
    entry.latest = entry.previous = { draft: detail.draft, composer: detail.composer };
    delete entry.acknowledged;
  }
  store.reconciled.set(detail.id, detail);
  if (entry?.state === 'failed') markSaved(store, entry);
}

async function checkAttempt(store: HistoryStore, id: string, entry: DraftEntry): Promise<void> {
  const stored = await readServedChat(store, id);
  if (stored.id !== id || store.drafts.get(id) !== entry) throw Error('ASSISTANT_HISTORY_UNSAVED');
  if (entry.attempted !== undefined && sameText(entry.attempted, stored)) entry.previous = entry.attempted;
  else if (!sameText(entry.previous, stored)) throw Error('ASSISTANT_HISTORY_UNSAVED');
}

async function flushDraft(store: HistoryStore, id: string, entry: DraftEntry): Promise<boolean> {
  try {
    while (store.drafts.get(id) === entry && entry.next !== undefined) {
      const next = entry.next;
      entry.next = undefined;
      if (entry.attempted !== undefined) await checkAttempt(store, id, entry);
      if (store.drafts.get(id) !== entry) return false;
      if (entry.next !== undefined) continue;
      entry.attempted = next;
      const { draft, composer } = entry.previous;
      const previous = draft === '' && composer === '' ? {} : { previous: { draft, composer } };
      const result = await write(store, { operation: 'draft', conversationId: id, ...previous, ...next });
      if (result.state !== 'saved' || result.conversationId !== id) throw Error('ASSISTANT_HISTORY_UNSAVED');
      if (store.drafts.get(id) !== entry) return false;
      delete entry.attempted;
      entry.previous = next;
      entry.acknowledged = { ...next, revision: result.revision };
      store.detailVersions.set(id, ++store.detailVersion);
    }
    if (store.drafts.get(id) !== entry) return false;
    markSaved(store, entry);
    return true;
  } catch {
    entry.state = 'failed';
    if (store.drafts.get(id) === entry && !store.signal.aborted) flagUnsaved(store);
    return false;
  }
}

export function saveDraft(store: HistoryStore, id: string, draft: string, composer: string): void {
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
  const { promise: drain, resolve, reject } = Promise.withResolvers<boolean>();
  const previous = saving?.previous ?? store.reconciled.get(id) ?? store.shownEdits.get(id)?.detail ?? conversation;
  const entry: DraftEntry = { previous: { draft: previous.draft, composer: previous.composer }, latest, next: latest, state: 'saving', drain };
  if (saving?.attempted !== undefined) entry.attempted = saving.attempted;
  drafts.set(id, entry);
  void flushDraft(store, id, entry).then(resolve, reject);
}

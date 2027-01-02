import { ASSISTANT_FAILURES } from '../../../models/dashboard/assistant.js';
import { flagNotice, write, type HistoryStore } from './assistant-history-store.js';

type DraftText = Readonly<{ draft: string; composer: string }>;
export type DraftEntry = {
  previous: DraftText;
  latest: DraftText;
  next: DraftText | undefined;
  drain: Promise<boolean>;
  state: 'saving' | 'saved' | 'failed';
  acknowledged?: DraftText & { revision: number };
};

const hasFailedDraft = (store: HistoryStore) => [...store.drafts.values()].some(draft => draft.state === 'failed');

export const flagUnsaved = (store: HistoryStore) => flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED);

async function flushDraft(store: HistoryStore, id: string, entry: DraftEntry): Promise<boolean> {
  try {
    while (store.drafts.get(id) === entry && entry.next !== undefined) {
      const next = entry.next;
      entry.next = undefined;
      const { draft, composer } = entry.previous;
      const previous = draft === '' && composer === '' ? {} : { previous: { draft, composer } };
      const result = await write(store, { operation: 'draft', conversationId: id, ...previous, ...next });
      if (result.state !== 'saved' || result.conversationId !== id) throw Error('ASSISTANT_HISTORY_UNSAVED');
      if (store.drafts.get(id) !== entry) return false;
      entry.previous = next;
      entry.acknowledged = { ...next, revision: result.revision };
      store.detailVersions.set(id, ++store.detailVersion);
    }
    if (store.drafts.get(id) !== entry) return false;
    entry.state = 'saved';
    if (store.notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED && !hasFailedDraft(store) && !store.blocked) flagNotice(store, '');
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
  const previous = saving?.previous ?? store.shownEdits.get(id)?.detail ?? conversation;
  const entry: DraftEntry = { previous: { draft: previous.draft, composer: previous.composer }, latest, next: latest, state: 'saving', drain };
  drafts.set(id, entry);
  void flushDraft(store, id, entry).then(resolve, reject);
}

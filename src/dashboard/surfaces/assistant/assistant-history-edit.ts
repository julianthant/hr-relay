import { ASSISTANT_FAILURES, type AssistantHistoryOperation, type AssistantHistoryView, type AssistantM1ConversationWire } from '../../../models/dashboard/assistant.js';
import type { AssistantEditPrecondition, HubChat } from '../shell/hub-shell-model.js';
import type { DraftEntry } from './assistant-history-drafts.js';
import { changed, inTurn, observe, readServedChat, readServedList, reload, write, type HistoryStore } from './assistant-history-store.js';

type Summary = AssistantHistoryView['chats'][number];
type EditCommand = { operation: 'rename'; title: string } | { operation: 'clear' };
const isStale = (cause: unknown) => cause instanceof Error && cause.cause === 'ASSISTANT_CONVERSATION_STALE';

const staleEdit = () => Error(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE, { cause: 'ASSISTANT_CONVERSATION_STALE' });
const summaryOf = (store: HistoryStore, id: string) => store.view.chats.find(row => row.id === id);
const editOf = ({ revision, editToken }: AssistantHistoryView['chats'][number]): AssistantEditPrecondition =>
  ({ expectedRevision: revision, expectedEditToken: editToken });

function sameConversation(seen: AssistantM1ConversationWire | undefined, served: AssistantM1ConversationWire | undefined): boolean {
  return seen !== undefined && served !== undefined && seen.id === served.id && seen.revision === served.revision && seen.title === served.title
    && seen.draft === served.draft && seen.composer === served.composer
    && seen.importTotal === served.importTotal && seen.importNotice === served.importNotice
    && JSON.stringify(seen.turnQueue) === JSON.stringify(served.turnQueue) && JSON.stringify(seen.messages) === JSON.stringify(served.messages);
}

async function readEditSummary(store: HistoryStore, original: AssistantHistoryView['chats'][number], revision: number) {
  await store.lists;
  const fresh = (await readServedList(store)).chats.find(row => row.id === original.id);
  if (fresh === undefined || fresh.revision !== revision || fresh.title !== original.title || fresh.createdAt !== original.createdAt) {
    throw staleEdit();
  }
  return fresh;
}

async function verifyEditReadback(store: HistoryStore, fresh: Summary, seen: AssistantM1ConversationWire | undefined) {
  const stored = await readServedChat(store, fresh.id);
  if (!sameConversation(seen, stored) || stored.revision !== fresh.revision || stored.title !== fresh.title) throw staleEdit();
  await verifySummary(store, fresh);
}

async function captureEdit(store: HistoryStore, chat: HubChat, automatic: boolean): Promise<AssistantEditPrecondition> {
  store.signal.throwIfAborted();
  const { id, title, edit } = chat;
  const selected = store.view.selectedId, original = summaryOf(store, id);
  if (original === undefined || edit === undefined || original.title !== title || original.editToken !== edit.expectedEditToken
    || original.revision !== edit.expectedRevision) throw staleEdit();
  const draft = store.drafts.get(id), latest = draft?.latest;
  const seen = store.conversations.get(id);
  const revision = automatic && seen?.title === title ? seen.revision : original.revision;
  if (draft && !await draft.drain) throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED);
  const fresh = await readEditSummary(store, original, revision);
  const shownToken = store.editTokens.get(id) ?? original.editToken;
  if (fresh.editToken !== shownToken && draft === undefined && revision === original.revision) throw staleEdit();
  if (!automatic && seen !== undefined || fresh.editToken !== original.editToken) await verifyEditReadback(store, fresh, seen);
  verifyEditScope(store, { selected, original, fresh, draft, latest, seen });
  return editOf(fresh);
}

type EditScope = Readonly<{
  selected: string | null;
  original: AssistantHistoryView['chats'][number];
  fresh: AssistantHistoryView['chats'][number];
  draft: DraftEntry | undefined;
  latest: DraftEntry['latest'] | undefined;
  seen: AssistantM1ConversationWire | undefined;
}>;

function verifyEditScope(store: HistoryStore, { selected, original, fresh, draft, latest, seen }: EditScope) {
  store.signal.throwIfAborted();
  const id = original.id;
  const current = summaryOf(store, id);
  if (store.view.selectedId !== selected || current?.editToken !== original.editToken && current?.editToken !== fresh.editToken
    || store.drafts.get(id) !== draft || draft?.latest !== latest || draft?.state === 'saving') throw staleEdit();
  if (latest !== undefined && (seen?.draft !== latest.draft || seen.composer !== latest.composer)) {
    throw staleEdit();
  }
  if (seen !== undefined && !sameConversation(seen, store.conversations.get(id))) throw staleEdit();
}

async function verifySummary(store: HistoryStore, summary: Summary): Promise<void> {
  const check = (await readServedList(store)).chats.find(row => row.id === summary.id);
  if (check === undefined || check.editToken !== summary.editToken || check.revision !== summary.revision || check.createdAt !== summary.createdAt
    || check.title !== summary.title) throw staleEdit();
}

async function readRecovery(store: HistoryStore, id: string): Promise<boolean> {
  const draft = store.drafts.get(id), latest = draft?.latest, saving = draft?.state === 'saving';
  const fresh = (await readServedList(store)).chats.find(row => row.id === id);
  if (fresh === undefined) return false;
  if (saving || draft?.state === 'failed') throw staleEdit();
  const detail = await readServedChat(store, id);
  await verifySummary(store, fresh);
  store.signal.throwIfAborted();
  if (detail.id !== id || detail.title !== fresh.title || detail.revision !== fresh.revision
    || store.drafts.get(id) !== draft || draft?.latest !== latest || !observe(store, detail)) throw staleEdit();
  store.drafts.delete(id);
  store.detailVersions.set(id, ++store.detailVersion);
  store.editTokens.set(id, fresh.editToken);
  store.reconciled.set(id, detail);
  store.view = { ...store.view, chats: store.view.chats.map(row => row.id === id ? fresh : row) };
  changed(store);
  return true;
}

async function reconcile(store: HistoryStore, id: string): Promise<void> {
  if (await inTurn(store, () => readRecovery(store, id))) return;
  await reload(store);
  if (summaryOf(store, id) !== undefined) throw staleEdit();
}

async function editPrecondition(store: HistoryStore, id: string, captured: AssistantEditPrecondition | null | undefined): Promise<AssistantEditPrecondition> {
  if (captured != null) return captured;
  if (captured === undefined) await store.lists;
  const chat = captured === undefined ? summaryOf(store, id) : undefined;
  if (chat !== undefined) return editOf(chat);
  await reload(store);
  throw staleEdit();
}

export function editCapture(store: HistoryStore) {
  const capturedAt = new WeakMap<AssistantEditPrecondition, { id: string; version: number | undefined }>();
  const invalid = new Map<string, Promise<void> | undefined>();
  const recover = (id: string) => {
    if (store.signal.aborted || !store.view.chats.some(row => row.id === id)) return Promise.resolve();
    const pending = invalid.get(id);
    if (pending !== undefined) return pending;
    const refreshing = reconcile(store, id).then(() => { invalid.delete(id); }, () => { invalid.set(id, undefined); });
    invalid.set(id, refreshing);
    return refreshing;
  };
  return {
    async prepareEdit(chat: HubChat, automatic = false) {
      const id = chat.id, draft = store.drafts.get(id), reconciled = store.reconciled.get(id);
      try {
        if (invalid.has(id)) throw staleEdit();
        const captured = await captureEdit(store, chat, automatic);
        if (invalid.has(id) || store.drafts.get(id) !== draft || store.reconciled.get(id) !== reconciled) throw staleEdit();
        capturedAt.set(captured, { id, version: store.detailVersions.get(id) });
        return captured;
      } catch (cause) {
        if (isStale(cause) && !automatic) await recover(id);
        throw cause;
      }
    },
    async write(id: string, captured: AssistantEditPrecondition | null | undefined, command: EditCommand) {
      const edit = await editPrecondition(store, id, captured);
      const at = capturedAt.get(edit);
      if (invalid.has(id) || at !== undefined && (at.id !== id || at.version !== store.detailVersions.get(id)
        || store.drafts.get(id)?.state === 'saving' || store.drafts.get(id)?.state === 'failed')) throw staleEdit();
      const operation: AssistantHistoryOperation = { ...command, conversationId: id, ...edit };
      try { await write(store, operation); }
      catch (cause) {
        if (isStale(cause)) await recover(id);
        throw cause;
      }
      if (command.operation === 'rename') await recover(id);
    },
  };
}

import { ASSISTANT_FAILURES, type AssistantHistoryOperation, type AssistantHistoryResult, type AssistantHistoryView, type AssistantM1ConversationWire } from '../../../models/dashboard/assistant.js';
import { ERROR_CATALOG } from '../../../models/failures/error-catalog.js';
import type { AssistantEditPrecondition, HubChat } from '../shell/hub-shell-model.js';
import { reviewFailure, type DraftEntry } from './assistant-history-drafts.js';
import { canAdvance, matchesSummary, reviewedTurn, sameConversation, withAcknowledgedDraft, type ShownEdit } from './assistant-history-edit-evidence.js';
import { changed, flagNotice, inTurn, observe, readServedChat, readServedList, reload, write, type HistoryStore } from './assistant-history-store.js';

type Summary = AssistantHistoryView['chats'][number];
type EditCommand = { operation: 'rename'; title: string } | { operation: 'clear' };
type EditOperation = Extract<AssistantHistoryOperation, { operation: EditCommand['operation'] }>;
const isStale = (cause: unknown) => cause instanceof Error && cause.cause === 'ASSISTANT_CONVERSATION_STALE';
const staleEdit = () => Error(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_STALE, { cause: 'ASSISTANT_CONVERSATION_STALE' });
const summaryOf = (store: HistoryStore, id: string) => store.view.chats.find(row => row.id === id);
const editOf = ({ revision, editToken }: Summary): AssistantEditPrecondition =>
  ({ expectedRevision: revision, expectedEditToken: editToken });
async function readEditSummary(store: HistoryStore, original: Summary, revision: number) {
  await store.lists;
  const fresh = (await readServedList(store)).chats.find(row => row.id === original.id);
  if (fresh === undefined || fresh.revision !== revision || fresh.title !== original.title || fresh.createdAt !== original.createdAt
    || fresh.expiresAt !== original.expiresAt) throw staleEdit();
  return fresh;
}
export async function verifyEditReadback(store: HistoryStore, fresh: Summary, seen: AssistantM1ConversationWire | undefined) {
  const stored = await readServedChat(store, fresh.id);
  if (!sameConversation(seen, stored) || stored.revision !== fresh.revision || stored.title !== fresh.title) throw staleEdit();
  await verifySummary(store, fresh);
}
function editTarget(store: HistoryStore, chat: HubChat) {
  const { id, title, edit } = chat;
  const original = summaryOf(store, id), shown = store.shownEdits.get(id);
  if (original === undefined || edit === undefined || original.title !== title || original.editToken !== edit.expectedEditToken
    || original.revision !== edit.expectedRevision) throw staleEdit();
  if (shown !== undefined && (shown.row.createdAt !== original.createdAt || shown.row.expiresAt !== original.expiresAt)) throw staleEdit();
  return { original, shown };
}
async function readChangedDetail(store: HistoryStore, { fresh: row, original, shown, cached }: EditScope, reviewed: ShownEdit | undefined) {
  if (reviewed === undefined || (cached?.revision ?? 0) > row.revision) throw staleEdit();
  if (reviewed !== shown && reviewed.detail?.revision === row.revision) {
    await verifyEditReadback(store, row, reviewed.detail);
    return;
  }
  if (row.editToken !== original.editToken || row.revision <= reviewed.row.revision || row.title === reviewed.row.title) throw staleEdit();
  const detail = await readServedChat(store, row.id);
  if (!matchesSummary(row, detail) || !canAdvance(reviewed, row, detail)
    || cached?.revision === row.revision && !sameConversation(cached, detail)) throw staleEdit();
  await verifySummary(store, row);
  return detail;
}
async function verifyEditDetail(store: HistoryStore, scope: EditScope, automatic: boolean) {
  const { fresh, original, draft, shown, cached } = scope;
  const tokenChanged = fresh.editToken !== (shown?.row.editToken ?? original.editToken);
  const displayed = reviewedTurn(shown, draft, fresh.revision);
  if (displayed !== undefined) {
    await verifyEditReadback(store, fresh, displayed);
    return displayed;
  }
  if (automatic) {
    if (tokenChanged && fresh.revision === original.revision && draft === undefined) throw staleEdit();
    if (fresh.editToken !== original.editToken) await verifyEditReadback(store, fresh, cached);
    return;
  }
  const reviewed = shown === undefined ? undefined : withAcknowledgedDraft(shown, draft, fresh.revision);
  if (tokenChanged) return readChangedDetail(store, scope, reviewed);
  if ((cached?.revision ?? 0) > fresh.revision) throw staleEdit();
  const seen = reviewed?.detail ?? cached;
  if (seen !== undefined || fresh.editToken !== original.editToken) await verifyEditReadback(store, fresh, seen);
}

async function captureEdit(store: HistoryStore, chat: HubChat, automatic: boolean): Promise<AssistantEditPrecondition> {
  store.signal.throwIfAborted();
  const { id, title } = chat, selected = store.view.selectedId;
  const { original, shown } = editTarget(store, chat);
  const draft = store.drafts.get(id), latest = draft?.latest;
  const cached = store.conversations.get(id);
  const reviewedRevision = shown?.turn?.revision ?? shown?.detail?.revision ?? original.revision;
  const revision = Math.max(original.revision, reviewedRevision, automatic && cached?.title === title ? cached.revision : 0);
  if (draft?.state === 'failed' && !automatic) throw staleEdit();
  if (draft && !await draft.drain) throw Error(ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED);
  const fresh = await readEditSummary(store, original, revision);
  const scope = { selected, original, fresh, draft, latest, cached, shown };
  const displayed = await verifyEditDetail(store, scope, automatic);
  verifyEditScope(store, scope);
  if (displayed !== undefined) store.shownEdits.set(id, { row: fresh, detail: displayed });
  return editOf(fresh);
}
type EditScope = Readonly<{
  selected: string | null;
  original: Summary;
  fresh: Summary;
  draft: DraftEntry | undefined;
  latest: DraftEntry['latest'] | undefined;
  cached: AssistantM1ConversationWire | undefined;
  shown: ShownEdit | undefined;
}>;
function verifyEditScope(store: HistoryStore, { selected, original, fresh, draft, latest, cached, shown }: EditScope) {
  store.signal.throwIfAborted();
  const id = original.id;
  const current = summaryOf(store, id);
  if (store.view.selectedId !== selected || current?.editToken !== original.editToken && current?.editToken !== fresh.editToken
    || store.shownEdits.get(id) !== shown || store.drafts.get(id) !== draft || draft?.latest !== latest || draft?.state === 'saving') throw staleEdit();
  if (latest !== undefined && (cached?.draft !== latest.draft || cached.composer !== latest.composer)) throw staleEdit();
  const currentDetail = store.conversations.get(id);
  if (cached !== currentDetail && !sameConversation(cached, currentDetail)) throw staleEdit();
}
async function verifySummary(store: HistoryStore, summary: Summary): Promise<void> {
  const check = (await readServedList(store)).chats.find(row => row.id === summary.id);
  if (check === undefined || check.editToken !== summary.editToken || check.revision !== summary.revision
    || check.createdAt !== summary.createdAt || check.title !== summary.title || check.expiresAt !== summary.expiresAt) throw staleEdit();
}
async function readRecovery(store: HistoryStore, id: string): Promise<boolean | 'superseded'> {
  const draft = store.drafts.get(id), latest = draft?.latest, saving = draft?.state === 'saving';
  const fresh = (await readServedList(store)).chats.find(row => row.id === id);
  if (fresh === undefined) return false;
  if (saving) return 'superseded';
  const detail = await readServedChat(store, id);
  if (store.drafts.get(id) !== draft || draft?.latest !== latest) return 'superseded';
  await verifySummary(store, fresh);
  store.signal.throwIfAborted();
  if (!matchesSummary(fresh, detail) || store.drafts.get(id) !== draft || draft?.latest !== latest) throw staleEdit();
  if (draft?.state === 'failed') {
    reviewFailure(store, draft, detail);
    if (store.drafts.get(id)?.state === 'failed') return true;
  }
  if (!observe(store, detail)) throw staleEdit();
  store.drafts.delete(id);
  store.detailVersions.set(id, ++store.detailVersion);
  store.shownEdits.set(id, { row: fresh, detail });
  store.reconciled.set(id, detail);
  store.view = { ...store.view, chats: store.view.chats.map(row => row.id === id ? fresh : row) };
  changed(store);
  return true;
}

async function reconcile(store: HistoryStore, id: string, renamed: boolean): Promise<void> {
  let result = await inTurn(store, () => readRecovery(store, id));
  if (renamed && result === 'superseded' && await store.drafts.get(id)?.drain) {
    result = await inTurn(store, () => readRecovery(store, id));
  }
  if (result === 'superseded') throw staleEdit();
  if (result) return;
  await reload(store);
  if (summaryOf(store, id) !== undefined) throw staleEdit();
}
function matchesReceipt(operation: EditOperation, receipt: AssistantHistoryResult): boolean {
  if (receipt.state === 'refused' || receipt.conversationId !== operation.conversationId) return false;
  return operation.operation === 'clear' ? receipt.state === 'cleared'
    : receipt.state === 'saved' && receipt.revision === operation.expectedRevision + 1;
}

export function editCapture(store: HistoryStore) {
  const capturedAt = new WeakMap<AssistantEditPrecondition, { id: string; version: number | undefined }>();
  const invalid = new Map<string, Promise<void> | undefined>();
  const recover = (id: string, renamed = false) => {
    if (store.signal.aborted || !store.view.chats.some(row => row.id === id)) return Promise.resolve();
    const pending = invalid.get(id);
    if (pending !== undefined) return pending;
    const refreshing = reconcile(store, id, renamed).then(() => { invalid.delete(id); }, () => {
      invalid.set(id, undefined);
      if (renamed && !store.signal.aborted && !store.notice) flagNotice(store, ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE);
    });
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
    async write(id: string, edit: AssistantEditPrecondition | null, command: EditCommand) {
      if (edit === null) {
        await reload(store);
        throw staleEdit();
      }
      const at = capturedAt.get(edit);
      if (invalid.has(id) || at === undefined || at.id !== id || at.version !== store.detailVersions.get(id)
        || store.drafts.get(id)?.state === 'saving' || store.drafts.get(id)?.state === 'failed') throw staleEdit();
      const operation: EditOperation = { ...command, conversationId: id, ...edit };
      try {
        if (!matchesReceipt(operation, await write(store, operation))) {
          invalid.set(id, undefined);
          throw Error(ERROR_CATALOG.ASSISTANT_OUTCOME_UNKNOWN.text);
        }
      } catch (cause) {
        if (isStale(cause)) await recover(id);
        throw cause;
      }
      if (command.operation === 'rename') await recover(id, true);
    },
  };
}

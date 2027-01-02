import type { AssistantHistoryView, AssistantM1ConversationWire } from '../../../models/dashboard/assistant.js';
import type { DraftEntry } from './assistant-history-drafts.js';
import type { HistoryStore } from './assistant-history-store.js';

type Summary = AssistantHistoryView['chats'][number];
export type ShownEdit = Readonly<{ row: Summary; detail?: AssistantM1ConversationWire; turn?: AssistantM1ConversationWire }>;

export function withAcknowledgedDraft(shown: ShownEdit, draft: DraftEntry | undefined, revision: number): ShownEdit {
  const saved = draft?.state === 'saved' ? draft.acknowledged : undefined;
  if (shown.detail === undefined || saved === undefined || saved.revision < shown.row.revision || saved.revision > revision) return shown;
  if (shown.detail.draft === saved.draft && shown.detail.composer === saved.composer) return shown;
  return { row: shown.row, detail: { ...shown.detail, draft: saved.draft, composer: saved.composer } };
}

export function matchesSummary(row: Summary | undefined, detail: AssistantM1ConversationWire): row is Summary {
  return row?.id === detail.id && row.revision === detail.revision && row.title === detail.title;
}

function sameContent(before: AssistantM1ConversationWire | undefined, after: AssistantM1ConversationWire): boolean {
  return (before?.draft ?? '') === after.draft && (before?.composer ?? '') === after.composer
    && (before?.importTotal ?? 0) === after.importTotal && (before?.importNotice ?? null) === after.importNotice
    && (before === undefined ? emptyQueue(after.turnQueue) : JSON.stringify(before.turnQueue) === JSON.stringify(after.turnQueue))
    && JSON.stringify(before?.messages ?? []) === JSON.stringify(after.messages);
}

function emptyQueue(queue: AssistantM1ConversationWire['turnQueue']): boolean {
  return queue === undefined || queue.revision === 0 && queue.activeId === null && queue.items.length === 0;
}

export function sameConversation(before: AssistantM1ConversationWire | undefined, after: AssistantM1ConversationWire | undefined): boolean {
  return before !== undefined && after !== undefined && before.id === after.id && before.revision === after.revision && before.title === after.title
    && sameContent(before, after);
}

type LocalMessages = Pick<ReadonlySet<string>, 'has'>;

function hasPeerWork(queue: AssistantM1ConversationWire['turnQueue'], local: LocalMessages): boolean {
  return (queue?.activeId != null && !local.has(queue.activeId)) || (queue?.items.some(item => !local.has(item.messageId)) ?? false);
}

function extendsLocalTranscript(before: AssistantM1ConversationWire, view: AssistantM1ConversationWire, local: LocalMessages): boolean {
  if (before.importTotal !== view.importTotal || before.importNotice !== view.importNotice
    || JSON.stringify(before.messages) !== JSON.stringify(view.messages.slice(0, before.messages.length))) return false;
  const added = view.messages.slice(before.messages.length);
  return added.some(({ payload: { recording } }) => recording.kind === 'reply' && local.has(recording.acceptedMessageId)) && added.every(message => {
    const record = message.payload.recording;
    return message.kind === 'turn' ? local.has(message.id) : record.kind === 'reply' && local.has(record.acceptedMessageId);
  });
}

export function rememberTurn(store: HistoryStore, view: AssistantM1ConversationWire, local: LocalMessages): void {
  const prior = store.shownEdits.get(view.id);
  const before = prior?.detail;
  if (prior === undefined || before === undefined || view.revision <= prior.row.revision || view.title !== prior.row.title) return;
  if (hasPeerWork(before.turnQueue, local) || hasPeerWork(view.turnQueue, local) || !extendsLocalTranscript(before, view, local)) return;
  const draft = store.drafts.get(view.id);
  const knownText = [before, draft?.previous, draft?.latest].some(text => text?.draft === view.draft && text.composer === view.composer);
  if (knownText) store.shownEdits.set(view.id, { ...prior, turn: view });
}

export function reviewedTurn(shown: ShownEdit | undefined, draft: DraftEntry | undefined, revision: number): AssistantM1ConversationWire | undefined {
  if (shown?.turn?.revision !== revision) return undefined;
  const reviewed = withAcknowledgedDraft(shown, draft, revision).detail;
  return reviewed && { ...shown.turn, draft: reviewed.draft, composer: reviewed.composer };
}

export function rememberSummaries(store: HistoryStore): void {
  for (const row of store.view.chats) {
    if (!store.shownEdits.has(row.id)) store.shownEdits.set(row.id, { row });
  }
}

export function rememberDetail(
  store: HistoryStore, row: Summary | undefined, detail: AssistantM1ConversationWire, { started, selected }: { started: number; selected?: true },
): void {
  if (!matchesSummary(row, detail) || started < (store.detailVersions.get(row.id) ?? 0)) return;
  const prior = store.shownEdits.get(row.id), draft = store.drafts.get(row.id);
  if (draft?.state === 'saving' || draft?.state === 'failed') return;
  if (prior?.row.editToken === row.editToken) {
    if (prior.detail === undefined && matchesSummary(prior.row, detail)) store.shownEdits.set(row.id, { row: prior.row, detail });
    return;
  }
  const firstSelection = selected === true && prior?.detail === undefined && draft === undefined;
  if (prior !== undefined) {
    const turn = prior.turn;
    const displayed = turn !== undefined && turn.revision < row.revision ? { row: prior.row, detail: turn } : prior;
    if (!canAdvance(withAcknowledgedDraft(displayed, draft, row.revision), row, detail, firstSelection)) return;
  }
  store.shownEdits.set(row.id, { row, detail });
}

export function canAdvance(prior: ShownEdit, row: Summary, detail: AssistantM1ConversationWire, firstSelection = false): boolean {
  return prior.row.createdAt === row.createdAt && prior.row.expiresAt === row.expiresAt
    && row.revision > prior.row.revision && (firstSelection || sameContent(prior.detail, detail));
}

import type { AssistantAcceptedTurn, AssistantM1ConversationWire, AssistantTurnOperation } from '../../../models/dashboard/assistant.js';
import { replyText } from './assistant-reply-parts-model.js';
import type { HistoryStore } from './assistant-history-store.js';

type Candidate = { session: object; messageId: string; title: string; answered: boolean; key: string | undefined; retry?: boolean };
export type TitleReceiver = (title: string, revision: number) => void;

function answeredPrompt(view: AssistantM1ConversationWire, messageId: string) {
  const turn = view.messages.find(row => row.id === messageId && row.kind === 'turn' && row.role === 'operator');
  if (turn?.delivery !== 'answered' || turn.payload.recording.kind !== 'accepted-turn') return;
  const accepted = turn.payload.recording.acceptedTurn;
  const linked = accepted.conversationId === view.id && accepted.messageId === messageId && view.messages.some(row =>
    row.ordinal > turn.ordinal && row.delivery === 'settled' && (row.kind === 'answer' || row.kind === 'proposal')
    && row.payload.recording.kind === 'reply' && row.payload.recording.acceptedMessageId === messageId);
  if (linked) return replyText(turn.payload.parts).slice(0, 55).trim();
}

function countTurns(view: AssistantM1ConversationWire, submitted: Map<string, number>, profileId: string) {
  for (const row of view.messages) {
    if (row.kind !== 'turn' || !submitted.has(row.id)) continue;
    const recording = row.payload.recording;
    if (recording.kind !== 'accepted-turn') return false;
    const turn = recording.acceptedTurn;
    if (turn.conversationId !== view.id || turn.messageId !== row.id || turn.profileId !== profileId || turn.acceptedRevision > view.revision) return false;
    if (submitted.get(row.id) !== 2) submitted.set(row.id, row.delivery === 'sending' ? 1 : 2);
  }
  return true;
}

function expectedRevision(base: number, submitted: Map<string, number>) {
  let revision = base;
  for (const count of submitted.values()) revision += count;
  return revision;
}

function provenRevision(store: HistoryStore, id: string, submitted: Map<string, number>, base: number) {
  const view = store.conversations.get(id), listed = store.current(id);
  if (store.signal.aborted || store.blocked || view?.title !== 'New chat' || listed?.title !== 'New chat') return;
  if (!countTurns(view, submitted, store.profileId)) return;
  const revision = expectedRevision(base, submitted);
  return view.revision <= revision && listed.revision <= revision ? revision : undefined;
}

type Enqueue = Extract<AssistantTurnOperation, { operation: 'enqueue' }>;

function missingAttempt(operation: Enqueue, view: AssistantM1ConversationWire) {
  const { conversationId, messageId, expectedRevision } = operation.request;
  return view.id === conversationId && view.revision === expectedRevision && view.turnQueue?.revision === operation.expectedQueueRevision
    && !view.messages.some(row => row.id === messageId) && !view.turnQueue.items.some(row => row.messageId === messageId);
}

function older(view: AssistantM1ConversationWire, known?: AssistantM1ConversationWire) {
  return known && (view.revision < known.revision || (view.turnQueue?.revision ?? 0) < (known.turnQueue?.revision ?? 0));
}

function titleAttempts(id: string, store: HistoryStore | undefined) {
  let candidate: Candidate | undefined;
  const submitted = new Map<string, number>();
  let closed = false;
  let latest: AssistantM1ConversationWire | undefined;
  function current(view: AssistantM1ConversationWire) {
    return view.id === id && !older(view, store?.conversations.get(id)) && !older(view, latest);
  }
  function revoke() {
    closed = true;
    candidate = undefined;
    latest = undefined;
    submitted.clear();
    store?.titles.delete(id);
  }
  return {
    submitted, revoke,
    first: () => candidate,
    latest: () => latest && (current(latest) ? latest : store?.conversations.get(id)),
    submit(this: void, messageId: string, text: string, session?: object, key?: string) {
      if (!session || closed) return;
      if (candidate?.retry) {
        if (candidate.session !== session || candidate.key !== key) return revoke();
        submitted.delete(candidate.messageId);
        candidate = undefined;
      }
      submitted.set(messageId, 0);
      candidate ??= { session, messageId, key, title: text.slice(0, 55).trim(), answered: false };
    },
    unreceived(this: void, operation: Enqueue, view: AssistantM1ConversationWire) {
      if (candidate?.messageId === operation.request.messageId && current(view) && missingAttempt(operation, view)) candidate.retry = true;
    },
    prompt(this: void, view: AssistantM1ConversationWire) {
      if (!candidate || !current(view)) return;
      latest = view;
      const { messageId } = candidate;
      if (view.messages.some(row => row.id === messageId) || view.turnQueue?.items.some(item => item.messageId === messageId)) candidate.retry = false;
      return answeredPrompt(view, messageId);
    },
  };
}

export function createChatTitle(id: string, store?: HistoryStore) {
  let receive: TitleReceiver | undefined, base = 1, selecting = 0;
  const { first, submitted, revoke, submit, unreceived, prompt, latest } = titleAttempts(id, store);
  function release() {
    const candidate = first();
    if (!candidate?.answered || !receive || selecting > 0) return;
    const revision = store ? provenRevision(store, id, submitted, base) : base + 2;
    const { title } = candidate;
    revoke();
    if (revision !== undefined && title) receive(title, revision);
  }
  function read(view = store?.conversations.get(id)) {
    const candidate = first();
    if (!candidate || !store || !view) return;
    const title = prompt(view);
    if (title === undefined || selecting > 0) return;
    candidate.title = title;
    if (view.title !== 'New chat' || !countTurns(view, submitted, store.profileId) || view.revision !== expectedRevision(base, submitted)) return revoke();
    candidate.answered = true;
    release();
  }
  return {
    revoke, submit, unreceived, read,
    holdSelection() { selecting++; },
    resumeSelection() {
      selecting--;
      const view = latest();
      if (!selecting && view) read(view);
      release();
    },
    advance() { base++; },
    replace() { if (first()) revoke(); },
    show(this: void, session: object, next?: TitleReceiver) {
      const candidate = first();
      if (candidate && candidate.session !== session) revoke();
      receive = next;
      release();
      return () => { receive = undefined; };
    },
    answered({ conversationId, messageId, profileId, acceptedRevision }: AssistantAcceptedTurn, revision: number) {
      const candidate = first();
      if (candidate?.messageId !== messageId || conversationId !== id || store && profileId !== store.profileId) return;
      if (revision > base + 2 || revision <= acceptedRevision) return revoke();
      submitted.set(messageId, 2);
      candidate.answered = true;
      release();
    },
  };
}

import type { AssistantAcceptedTurn, AssistantM1ConversationWire } from '../../../models/dashboard/assistant.js';
import type { HistoryStore } from './assistant-history-store.js';

type Candidate = { session: object; messageId: string; title: string; answered: boolean };
export type TitleReceiver = (title: string, revision: number) => void;

function linkedAnswer(view: AssistantM1ConversationWire, messageId: string) {
  const turn = view.messages.find(row => row.id === messageId && row.kind === 'turn');
  if (turn?.delivery !== 'answered' || turn.payload.recording.kind !== 'accepted-turn') return false;
  const accepted = turn.payload.recording.acceptedTurn;
  return accepted.conversationId === view.id && accepted.messageId === messageId && view.messages.some(row =>
    row.ordinal > turn.ordinal && row.delivery === 'settled' && (row.kind === 'answer' || row.kind === 'proposal')
    && row.payload.recording.kind === 'reply' && row.payload.recording.acceptedMessageId === messageId);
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
  const view = store.conversations.get(id), listed = store.view.chats.find(chat => chat.id === id);
  if (store.signal.aborted || store.blocked || view?.title !== 'New chat' || listed?.title !== 'New chat') return;
  if (!countTurns(view, submitted, store.profileId)) return;
  const revision = expectedRevision(base, submitted);
  return view.revision <= revision && listed.revision <= revision ? revision : undefined;
}

export function createChatTitle(id: string, store?: HistoryStore) {
  let candidate: Candidate | undefined, receive: TitleReceiver | undefined;
  let revoked = false, base = 1;
  const submitted = new Map<string, number>();
  function revoke() {
    revoked = true;
    candidate = undefined;
    submitted.clear();
    store?.titles.delete(id);
  }
  function release() {
    if (!candidate?.answered || !receive) return;
    const revision = store ? provenRevision(store, id, submitted, base) : base + 2;
    const { title } = candidate;
    revoke();
    if (revision !== undefined && title) receive(title, revision);
  }
  return {
    revoke,
    advance() { base++; },
    replace() { if (candidate) revoke(); },
    submit(messageId: string, text: string, session?: object) {
      if (revoked || !session) return;
      submitted.set(messageId, 0);
      candidate ??= { session, messageId, title: text.slice(0, 55).trim(), answered: false };
    },
    show(session: object, next?: TitleReceiver) {
      if (candidate && candidate.session !== session) revoke();
      receive = next;
      release();
      return () => { receive = undefined; };
    },
    answered({ conversationId, messageId, profileId, acceptedRevision }: AssistantAcceptedTurn, revision: number) {
      if (candidate?.messageId !== messageId || conversationId !== id || store && profileId !== store.profileId) return;
      if (revision > base + 2 || revision <= acceptedRevision) return revoke();
      submitted.set(messageId, 2);
      candidate.answered = true;
      release();
    },
    read(view = store?.conversations.get(id)) {
      if (!candidate || !store || view?.id !== id || !linkedAnswer(view, candidate.messageId)) return;
      if (view.title !== 'New chat' || !countTurns(view, submitted, store.profileId) || view.revision !== expectedRevision(base, submitted)) return revoke();
      candidate.answered = true;
      release();
    },
  };
}

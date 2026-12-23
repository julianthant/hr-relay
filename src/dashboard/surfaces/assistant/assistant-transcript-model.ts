import { ASSISTANT_FAILURES, type AssistantM1ConversationWire, type AssistantProposalMark, type AssistantReplyPart } from '../../../models/dashboard/assistant.js';
import type { AssistantMessage, AssistantState } from './assistant-model.js';
import type { AssistantOrigin } from './assistant-origin-model.js';
import { replyText } from './assistant-reply-parts-model.js';

export const ASSISTANT_PROPOSAL_CAPTION = 'Review this proposal. No action has been applied.';
export const ASSISTANT_UNSAVED_REPLY = 'The reply was not saved. Do not resend it; ask again as a new message.';
const RESTORED_PROPOSAL = 'This earlier request is no longer available. Ask again.';
const PENDING_REPLY = 'This request is still waiting for its reply.';
const IMPORT_NOTICES = { 'unknown': "The previous request's outcome is unknown. Do not retry it.", 'proposal-expired': 'The previous request expired. Ask again.' } as const;

type Row = AssistantM1ConversationWire['messages'][number];
type OriginMap = ReadonlyMap<string, AssistantOrigin>;

function quotaExplained(view: AssistantM1ConversationWire): Set<string> {
  const quotaRefusals = new Set(view.messages.filter(row => row.delivery === 'refused' && row.code === 'ASSISTANT_USAGE_LIMIT').map(row => row.id));
  return new Set(view.messages.flatMap(({ payload }) =>
    payload.recording.kind === 'reply' && quotaRefusals.has(payload.recording.acceptedMessageId) ? [payload.recording.acceptedMessageId] : []));
}

function importNotice(view: AssistantM1ConversationWire): AssistantMessage[] {
  return view.importNotice === null ? [] : [{ id: `${view.id}-import-notice`, role: 'assistant', text: IMPORT_NOTICES[view.importNotice] }];
}

function withOrigin(message: AssistantMessage, origin: AssistantOrigin | undefined): AssistantMessage {
  return origin === undefined ? message : { ...message, origin };
}

function watchedRun({ payload }: Row): string | undefined {
  if (payload.recording.kind !== 'run-watch') return undefined;
  const runs: Extract<AssistantReplyPart, { kind: 'text' }>['runs'] = payload.parts.flatMap(part => part.kind === 'text' ? part.runs : []);
  return runs.flatMap(run => run.kind === 'link' && run.target.kind === 'run' ? [run.target.runId] : []).at(0);
}

type RowContext = Readonly<{ mark: AssistantProposalMark | undefined; framed: ReadonlySet<string>; origins: OriginMap | undefined; imported: boolean }>;
function rowMessage(row: Row, explained: ReadonlySet<string>, { mark, framed, origins, imported }: RowContext): AssistantMessage {
  const saved: readonly AssistantReplyPart[] = row.payload.parts, text = replyText(saved);
  const onFrame = (part: AssistantReplyPart) => part.kind === 'answered' && part.attribution.kind === 'assistant' && framed.has(part.attribution.acceptedMessageId);
  const parts = saved.filter(part => !onFrame(part));
  const record = row.payload.recording;
  const origin = record.kind === 'reply' ? origins?.get(record.acceptedMessageId) : origins?.get(row.id);
  if (row.kind === 'proposal' && text === ASSISTANT_PROPOSAL_CAPTION) return withOrigin({ id: row.id, role: 'assistant', text: RESTORED_PROPOSAL }, origin);
  if (record.kind === 'reply' && explained.has(record.acceptedMessageId))
    return withOrigin({ id: `${record.acceptedMessageId}-refused`, role: 'assistant', text, code: 'ASSISTANT_USAGE_LIMIT' }, origin);
  const run = watchedRun(row);
  return withOrigin({
    id: row.id, role: row.role, text, ...(imported ? {} : { at: row.at }), ...(run === undefined ? {} : { watchedRun: run }),
    ...(record.kind === 'reply' ? { parts } : {}),
    ...(mark === undefined ? {} : { proposal: { ...mark, from: mark.from - saved.slice(0, mark.from).filter(onFrame).length } }),
    ...(row.attachments.length === 0 ? {} : { attachments: row.attachments }),
  }, origin);
}

function deliveryMessages(row: Row, view: AssistantM1ConversationWire, explained: ReadonlySet<string>, origins?: OriginMap): AssistantMessage[] {
  const messages: AssistantMessage[] = [];
  if (row.kind !== 'turn') return messages;
  const origin = origins?.get(row.id);
  if (row.delivery === 'refused' && row.code !== null && !explained.has(row.id))
    messages.push(withOrigin({ id: `${row.id}-refused`, role: 'assistant', text: ASSISTANT_FAILURES[row.code], code: row.code }, origin));
  if (row.delivery === 'delivery-unknown') messages.push(withOrigin({ id: `${row.id}-unknown`, role: 'assistant', text: ASSISTANT_UNSAVED_REPLY }, origin));
  if (row.delivery === 'sending' && view.turnQueue === undefined) messages.push(withOrigin({ id: `${row.id}-sending`, role: 'assistant', text: PENDING_REPLY }, origin));
  return messages;
}

function queuedOriginsOf(view: AssistantM1ConversationWire, origins?: OriginMap): Readonly<Record<string, AssistantOrigin>> | undefined {
  if (origins === undefined || view.turnQueue === undefined) return undefined;
  const entries = view.turnQueue.items.flatMap(item => {
    const origin = origins.get(item.messageId);
    return origin === undefined ? [] : [[item.messageId, origin] as const];
  });
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

export function restoredState(view: AssistantM1ConversationWire, origins?: OriginMap): AssistantState | undefined {
  const explained = quotaExplained(view), marks = new Map(view.proposals?.map(mark => [mark.messageId, mark]));
  const framed = new Set(view.proposals?.flatMap(mark => mark.state === 'answered' ? [mark.answer.messageId] : []));
  const messages: AssistantMessage[] = view.importTotal === 0 ? importNotice(view) : [];
  for (const row of view.messages) {
    messages.push(rowMessage(row, explained, { mark: marks.get(row.id), framed, origins, imported: row.ordinal <= view.importTotal }), ...deliveryMessages(row, view, explained, origins));
    if (row.ordinal === view.importTotal) messages.push(...importNotice(view));
  }
  if (messages.length === 0 && !view.draft && view.turnQueue === undefined) return undefined;
  const queuedOrigins = queuedOriginsOf(view, origins);
  return {
    draft: view.draft, messages, sequence: view.messages.length, restored: true, turn: { state: 'idle' }, sessions: view.sessions,
    ...(view.turnQueue === undefined ? {} : { turnQueue: view.turnQueue }),
    ...(queuedOrigins === undefined ? {} : { queuedOrigins }),
    crossCheck: view.crossCheck,
  };
}

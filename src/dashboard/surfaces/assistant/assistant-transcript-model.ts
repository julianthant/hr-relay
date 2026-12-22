import { ASSISTANT_FAILURES, type AssistantM1ConversationWire, type AssistantProposalMark } from '../../../models/dashboard/assistant.js';
import type { AssistantMessage, AssistantState } from './assistant-model.js';
import { replyText } from './assistant-reply-parts-model.js';

export const ASSISTANT_PROPOSAL_CAPTION = 'Review this proposal. No action has been applied.';
export const ASSISTANT_UNSAVED_REPLY = 'The reply was not saved. Do not resend it; ask again as a new message.';
const RESTORED_PROPOSAL = 'This earlier request is no longer available. Ask again.';
const PENDING_REPLY = 'This request is still waiting for its reply.';
const IMPORT_NOTICES = { 'unknown': "The previous request's outcome is unknown. Do not retry it.", 'proposal-expired': 'The previous request expired. Ask again.' } as const;

type Row = AssistantM1ConversationWire['messages'][number];

function quotaExplained(view: AssistantM1ConversationWire): Set<string> {
  const quotaRefusals = new Set(view.messages.filter(row => row.delivery === 'refused' && row.code === 'ASSISTANT_USAGE_LIMIT').map(row => row.id));
  return new Set(view.messages.flatMap(({ payload }) =>
    payload.recording.kind === 'reply' && quotaRefusals.has(payload.recording.acceptedMessageId) ? [payload.recording.acceptedMessageId] : []));
}

function importNotice(view: AssistantM1ConversationWire): AssistantMessage[] {
  return view.importNotice === null ? [] : [{ id: `${view.id}-import-notice`, role: 'assistant', text: IMPORT_NOTICES[view.importNotice] }];
}

function rowMessage(row: Row, explained: ReadonlySet<string>, mark: AssistantProposalMark | undefined): AssistantMessage {
  const text = replyText(row.payload.parts);
  const record = row.payload.recording;
  if (row.kind === 'proposal' && text === ASSISTANT_PROPOSAL_CAPTION) return { id: row.id, role: 'assistant', text: RESTORED_PROPOSAL };
  if (record.kind === 'reply' && explained.has(record.acceptedMessageId)) return { id: `${record.acceptedMessageId}-refused`, role: 'assistant', text, code: 'ASSISTANT_USAGE_LIMIT' };
  return { id: row.id, role: row.role, text, ...(record.kind === 'reply' ? { parts: row.payload.parts } : {}),
    ...(mark === undefined ? {} : { proposal: { from: mark.from, state: mark.state } }),
    ...(row.attachments.length === 0 ? {} : { attachments: row.attachments }) };
}

function deliveryMessages(row: Row, view: AssistantM1ConversationWire, explained: ReadonlySet<string>): AssistantMessage[] {
  const messages: AssistantMessage[] = [];
  if (row.kind !== 'turn') return messages;
  if (row.delivery === 'refused' && row.code !== null && !explained.has(row.id)) messages.push({ id: `${row.id}-refused`, role: 'assistant', text: ASSISTANT_FAILURES[row.code], code: row.code });
  if (row.delivery === 'delivery-unknown') messages.push({ id: `${row.id}-unknown`, role: 'assistant', text: ASSISTANT_UNSAVED_REPLY });
  if (row.delivery === 'sending' && view.turnQueue === undefined) messages.push({ id: `${row.id}-sending`, role: 'assistant', text: PENDING_REPLY });
  return messages;
}

export function restoredState(view: AssistantM1ConversationWire): AssistantState | undefined {
  const explained = quotaExplained(view), marks = new Map(view.proposals?.map(mark => [mark.messageId, mark]));
  const messages: AssistantMessage[] = view.importTotal === 0 ? importNotice(view) : [];
  for (const row of view.messages) {
    messages.push(rowMessage(row, explained, marks.get(row.id)), ...deliveryMessages(row, view, explained));
    if (row.ordinal === view.importTotal) messages.push(...importNotice(view));
  }
  if (messages.length === 0 && !view.draft && view.turnQueue === undefined) return undefined;
  return { draft: view.draft, messages, sequence: view.messages.length, restored: true, turn: { state: 'idle' }, sessions: view.sessions,
    ...(view.turnQueue === undefined ? {} : { turnQueue: view.turnQueue }), crossCheck: view.crossCheck };
}

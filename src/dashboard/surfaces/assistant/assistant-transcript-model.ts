import { ASSISTANT_FAILURES, type AssistantM1ConversationWire, type AssistantProposalMark, type AssistantReplyPart } from '../../../models/dashboard/assistant.js';
import { canonicalJsonStringify } from '../../../rules/validation/canonical-json.js';
import type { AssistantMessage, AssistantState } from './assistant-model.js';
import type { AssistantOrigin } from './assistant-origin-model.js';
import { handOver, replyText } from './assistant-reply-parts-model.js';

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

type RowContext = Readonly<{ mark: AssistantProposalMark | undefined; framed: ReadonlySet<string>; origins: OriginMap | undefined; imported: boolean }>;
function rowMessage(row: Row, explained: ReadonlySet<string>, { mark, framed, origins, imported }: RowContext): AssistantMessage {
  const saved: readonly AssistantReplyPart[] = row.payload.parts, text = replyText(saved);
  const onFrame = (part: AssistantReplyPart) => part.kind === 'answered' && part.attribution.kind === 'assistant' && framed.has(part.attribution.acceptedMessageId);
  const parts = saved.filter(part => !onFrame(part)), shown = (at: number) => at - saved.slice(0, at).filter(onFrame).length;
  const record = row.payload.recording;
  const origin = record.kind === 'reply' ? origins?.get(record.acceptedMessageId) : origins?.get(row.id);
  if (row.kind === 'proposal' && text === ASSISTANT_PROPOSAL_CAPTION) return withOrigin({ id: row.id, role: 'assistant', text: RESTORED_PROPOSAL }, origin);
  if (record.kind === 'reply' && explained.has(record.acceptedMessageId))
    return withOrigin({ id: `${record.acceptedMessageId}-refused`, role: 'assistant', text, code: 'ASSISTANT_USAGE_LIMIT' }, origin);
  return withOrigin({
    id: row.id, role: row.role, text, ...(imported ? {} : { at: row.at }),
    ...(record.kind === 'reply' ? { parts } : {}),
    ...(mark === undefined ? {} : { proposal: { ...mark, from: shown(mark.from),
      ...(mark.plan === undefined ? {} : { plan: { ...mark.plan, steps: mark.plan.steps.map(step => ({ ...step, at: shown(step.at) })) } }) } }),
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

export function withStartedRuns(messages: readonly AssistantMessage[]): readonly AssistantMessage[] {
  const next = [...messages];
  messages.forEach((message, index) => {
    const { proposal } = message;
    if (proposal?.state !== 'answered') return;
    const asked = messages.findIndex(({ id }) => id === proposal.answer.messageId), reply = messages.at(asked + 1);
    const given = asked === -1 || reply?.role !== 'assistant' || reply.parts === undefined ? undefined : handOver(reply.parts);
    if (reply === undefined || given === undefined) return;
    next[index] = { ...message, proposal: { ...proposal, started: given.started } };
    next[asked + 1] = { ...reply, parts: given.rest };
  });
  return next;
}

function chainMessage(chain: NonNullable<AssistantM1ConversationWire['chain']>, origin: AssistantOrigin | undefined): AssistantMessage {
  return withOrigin({ id: `chain-${chain.id}`, role: 'assistant', chain, text: replyText(chain.parts), parts: chain.parts }, origin);
}

export function progressMessages(previous: readonly AssistantMessage[], messages: readonly AssistantMessage[],
  chain?: AssistantM1ConversationWire['chain'], origin?: AssistantOrigin): readonly AssistantMessage[] {
  const next = messages.filter(message => message.chain === undefined);
  const saved = (parts: readonly AssistantReplyPart[]) => {
    const content = canonicalJsonStringify(parts);
    return next.some(message => message.chain === undefined && message.parts !== undefined && canonicalJsonStringify(message.parts) === content);
  };
  let pending = chain;
  for (const [index, message] of previous.entries()) {
    if (message.chain === undefined) continue;
    if (pending && message.chain.id === pending.id) {
      if (!saved(pending.parts)) next.splice(index, 0, chainMessage(pending, message.origin ?? origin));
      pending = undefined;
    } else if (message.chain.state === 'stopped' && !saved(message.chain.parts)) {
      next.splice(index, 0, message);
    }
  }
  if (pending && !saved(pending.parts)) next.push(chainMessage(pending, origin));
  return withStartedRuns(next);
}

export function restoredState(view: AssistantM1ConversationWire, origins?: OriginMap, previous: readonly AssistantMessage[] = []): AssistantState | undefined {
  const explained = quotaExplained(view), marks = new Map(view.proposals?.map(mark => [mark.messageId, mark]));
  const framed = new Set(view.proposals?.flatMap(mark => mark.state === 'answered' ? [mark.answer.messageId] : []));
  const messages: AssistantMessage[] = view.importTotal === 0 ? importNotice(view) : [];
  for (const row of view.messages) {
    messages.push(rowMessage(row, explained, { mark: marks.get(row.id), framed, origins, imported: row.ordinal <= view.importTotal }), ...deliveryMessages(row, view, explained, origins));
    if (row.ordinal === view.importTotal) messages.push(...importNotice(view));
  }
  const active = view.turnQueue?.activeId;
  const shown = progressMessages(previous, messages, view.chain, active == null ? undefined : origins?.get(active));
  if (shown.length === 0 && !view.draft && view.turnQueue === undefined) return undefined;
  return {
    draft: view.draft, messages: shown, sequence: view.messages.length, restored: true, turn: { state: 'idle' }, sessions: view.sessions,
    ...(view.turnQueue === undefined ? {} : { turnQueue: view.turnQueue }),
  };
}

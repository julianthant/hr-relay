import type { AssistantReplyPart, AssistantSessionView } from '../../../models/dashboard/assistant.js';
import { formatDay, formatDuration, formatMonthDay, formatTime, formatWeekday } from '../../lib/date-format.js';
import type { AssistantMessage } from './assistant-model.js';
import { replyText, SESSION_CHIP_STATE, sessionStatus, type ReplyBlock } from './assistant-reply-parts-model.js';

export type Sessions = ReadonlyMap<string, AssistantSessionView>;
type Messages = readonly AssistantMessage[];
type SessionPart = Extract<AssistantReplyPart, { kind: 'session' }>;
type Turn = Readonly<{ asked: AssistantMessage | undefined; replies: Messages }>;
type Fold = Readonly<{ earlier: Messages; shown: Messages }>;
export type TurnView = Readonly<{ key: string; asked: AssistantMessage | undefined; startedAt: string | undefined; worked: string | undefined; earlier: Messages; shown: Messages }>;

const LONG_BREAK_MS = 60 * 60 * 1000;
const isOver = (view: AssistantSessionView | undefined) => view !== undefined && ['finished', 'failed'].includes(SESSION_CHIP_STATE[view.state]);

function turnsOf(messages: Messages): Turn[] {
  const turns: { asked: AssistantMessage | undefined; replies: AssistantMessage[] }[] = [];
  for (const message of messages) {
    const turn = turns.at(-1);
    if (message.role === 'operator') turns.push({ asked: message, replies: [] });
    else if (turn === undefined) turns.push({ asked: undefined, replies: [message] });
    else turn.replies.push(message);
  }
  return turns;
}

const partsOf = (messages: Messages) => messages.flatMap(message => message.parts ?? []);
const isStep = (part: AssistantReplyPart) => part.kind === 'session' || part.kind === 'plan';
const isDone = (part: AssistantReplyPart, sessions: Sessions) => part.kind === 'plan'
  ? part.steps.every(step => step.state !== 'running' && step.state !== 'waiting-for-yes') : part.kind !== 'session' || isOver(sessions.get(part.runId));

const answerStart = (parts: readonly AssistantReplyPart[]) => parts.findLastIndex(part => part.kind !== 'text' && part.kind !== 'bullets') + 1;

export function lastAnswer(messages: Messages): string | undefined {
  const last = messages.at(-1);
  if (last?.role !== 'assistant' || last.code !== undefined || last.proposal !== undefined) return undefined;
  const text = last.parts === undefined ? last.text : replyText(last.parts.slice(answerStart(last.parts)));
  return text.trim() === '' ? undefined : text;
}

function splitLast(last: AssistantMessage): Fold | undefined {
  const { parts, proposal } = last;
  if (parts === undefined) return { earlier: [], shown: [last] };
  const from = proposal?.from ?? answerStart(parts);
  if (from === parts.length) return undefined;
  return { earlier: from === 0 ? [] : [{ id: `${last.id}-steps`, role: last.role, text: '', parts: parts.slice(0, from) }],
    shown: [{ ...last, parts: parts.slice(from), ...(proposal === undefined ? {} : { proposal: { ...proposal, from: 0 } }) }] };
}

function splitAnswer(replies: Messages): Fold | undefined {
  const watched = replies.findLastIndex(reply => reply.watchedRun === undefined) + 1;
  if (watched < replies.length) return { earlier: replies.slice(0, watched), shown: replies.slice(watched) };
  const last = replies.at(-1), split = last && splitLast(last);
  return split && { earlier: [...replies.slice(0, -1), ...split.earlier], shown: split.shown };
}

function foldTurn({ asked, replies }: Turn, sessions: Sessions): Fold & { worked: string } | undefined {
  const parts = partsOf(replies), end = replies.at(-1)?.at;
  if (asked?.at === undefined || end === undefined || replies.some(reply => reply.code !== undefined) || !parts.every(part => isDone(part, sessions))) return undefined;
  const runs = new Set(parts.flatMap(part => part.kind === 'session' ? [part.runId] : []));
  if (replies.some(({ watchedRun }) => watchedRun !== undefined && !runs.has(watchedRun))) return undefined;
  const split = splitAnswer(replies), seconds = (Date.parse(end) - Date.parse(asked.at)) / 1000;
  return split === undefined || seconds < 1 || !partsOf(split.earlier).some(isStep) ? undefined : { ...split, worked: formatDuration(seconds) };
}

function startsAnew(at: string, before: string | undefined, now: Date): boolean {
  return formatDay(at) !== formatDay(before ?? now) || before !== undefined && Date.parse(at) - Date.parse(before) >= LONG_BREAK_MS;
}

export function turnViews(messages: Messages, sessions: Sessions, { active, now }: Readonly<{ active: boolean; now: Date }>): TurnView[] {
  const turns = turnsOf(messages);
  let before: string | undefined;
  return turns.map((turn, index) => {
    const { asked, replies } = turn, at = asked?.at;
    const startedAt = at !== undefined && startsAnew(at, before, now) ? at : undefined;
    before = [asked, ...replies].findLast(message => message?.at !== undefined)?.at ?? before;
    const fold = active && index === turns.length - 1 ? undefined : foldTurn(turn, sessions);
    return { key: asked?.id ?? replies[0].id, asked, startedAt, worked: fold?.worked, earlier: fold?.earlier ?? [], shown: fold?.shown ?? replies };
  });
}

export const turnTime = (at: string) => `${formatWeekday(at, undefined, 'short')}, ${formatMonthDay(at, undefined, 'short')} at ${formatTime(at)}`;

export function stepRows(blocks: readonly ReplyBlock[], sessions: Sessions | undefined): (ReplyBlock | Readonly<{ kind: 'steps'; steps: readonly SessionPart[] }>)[] {
  const rows: (ReplyBlock | { kind: 'steps'; steps: SessionPart[] })[] = [];
  for (const block of blocks) {
    const last = rows.at(-1);
    if (Array.isArray(block) || block.kind !== 'session' || !isOver(sessions?.get(block.runId))) rows.push(block);
    else if (last !== undefined && !Array.isArray(last) && last.kind === 'steps') last.steps.push(block);
    else rows.push({ kind: 'steps', steps: [block] });
  }
  return rows;
}

export function stepsLabel(steps: readonly SessionPart[], sessions: Sessions | undefined): string {
  const counts = new Map<string, number>();
  for (const { runId } of steps) {
    const view = sessions?.get(runId);
    const status = view === undefined ? 'started' : sessionStatus({ state: view.state, meta: view.state }).toLowerCase();
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return [...counts].map(([status, count], index) => `${String(count)}${index === 0 ? count === 1 ? ' run' : ' runs' : ''} ${status}`).join(', ');
}

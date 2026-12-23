import { formatDay, formatMonthDay, formatTime, formatWeekday } from '../../lib/date-format.js';
import type { AssistantReplyPart } from '../../../models/dashboard/assistant.js';
import type { AssistantMessage } from './assistant-model.js';
import { replyText } from './assistant-reply-parts-model.js';

type Messages = readonly AssistantMessage[];
type Turn = Readonly<{ asked: AssistantMessage | undefined; replies: Messages }>;
type TurnView = Turn & Readonly<{ key: string; startedAt: string | undefined }>;

const LONG_BREAK_MS = 60 * 60 * 1000;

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

const answerStart = (parts: readonly AssistantReplyPart[]) => parts.findLastIndex(part => part.kind !== 'text' && part.kind !== 'bullets') + 1;

export function lastAnswer(messages: Messages): string | undefined {
  const last = messages.at(-1);
  if (last?.role !== 'assistant' || last.code !== undefined || last.proposal !== undefined) return undefined;
  const text = last.parts === undefined ? last.text : replyText(last.parts.slice(answerStart(last.parts)));
  return text.trim() === '' ? undefined : text;
}

function startsAnew(at: string, before: string | undefined, now: Date): boolean {
  return formatDay(at) !== formatDay(before ?? now) || before !== undefined && Date.parse(at) - Date.parse(before) >= LONG_BREAK_MS;
}

export function turnViews(messages: Messages, now: Date): TurnView[] {
  let before: string | undefined;
  return turnsOf(messages).map(({ asked, replies }) => {
    const at = asked?.at, startedAt = at !== undefined && startsAnew(at, before, now) ? at : undefined;
    before = [asked, ...replies].findLast(message => message?.at !== undefined)?.at ?? before;
    return { key: asked?.id ?? replies[0].id, asked, startedAt, replies };
  });
}

export const turnTime = (at: string) => `${formatWeekday(at, undefined, 'short')}, ${formatMonthDay(at, undefined, 'short')} at ${formatTime(at)}`;

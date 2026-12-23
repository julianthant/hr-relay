import { ASSISTANT_FAILURES } from '../../../models/dashboard/assistant.js';
import { READ_ONLY_REASONS } from '../../state/dashboard-access-model.js';
import type { useAssistantController } from '../assistant/assistant-controller-model.js';
import { ASSISTANT_UNKNOWN_NOTICE } from '../assistant/assistant-model.js';

type Served = ReturnType<typeof useAssistantController>;
export type NoticeAction = Readonly<{ label: string; onClick: () => void }>;
export type ChatNoticeView = Readonly<{ title: string; detail?: string; live: 'alert' | 'status'; action?: NoticeAction | undefined }>;
export type OpenSettings = (section?: string, target?: string) => void;
type NoticeContext = Readonly<{ historyNotice: string | undefined; error: string | null; onOpenSettings: OpenSettings | undefined; onRetryHistory: (() => void) | undefined }>;

export function noticeWords(sentence: string): Pick<ChatNoticeView, 'title' | 'detail'> {
  const [title, ...steps] = sentence.split(/(?<=[.!?]) (?=\p{Lu})/u);
  const detail = steps.filter(step => !step.startsWith('Try again')).join(' ');
  return { title: title.replace(/\.$/u, ''), ...(detail === '' ? {} : { detail }) };
}

export const showsAccountNotice = ({ readOnlyReason, accountAvailable, accountAction }: Served) =>
  readOnlyReason !== READ_ONLY_REASONS.sample && !accountAvailable && accountAction !== undefined;

function accountNotice(served: Served, onOpenSettings: OpenSettings | undefined): ChatNoticeView | undefined {
  const { accountAction, accountRetry, accountNotice: sentence, readOnlyReason } = served;
  if (!showsAccountNotice(served)) return undefined;
  const label = readOnlyReason !== undefined ? 'View connection settings' : accountAction === 'sign-in' ? 'Sign in' : 'Open Settings';
  const action = accountAction === 'retry' ? { label: 'Retry', onClick: accountRetry } : onOpenSettings && { label, onClick: () => onOpenSettings('general', 'chatgpt.account') };
  return { ...noticeWords(sentence), live: 'alert', action };
}

function historyNoticeView({ canCompose }: Served, notice: string | undefined, onRetry: (() => void) | undefined): ChatNoticeView | undefined {
  if (!notice) return undefined;
  if (notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE) return { title: 'Could not load chat history', live: 'alert', action: onRetry && { label: 'Retry', onClick: onRetry } };
  if (notice === ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED) return { title: 'Chat not saved', live: 'status', ...(canCompose ? {} : { detail: 'Sending is paused.' }) };
  return { ...noticeWords(notice), live: 'status' };
}

function replyNotice({ state: { turn, messages, draft }, accountAvailable, onAction }: Served): ChatNoticeView | undefined {
  const last = messages.at(-1);
  if (turn.state === 'failed') return { title: 'Reply unavailable', live: 'alert',
    action: accountAvailable && draft === turn.prompt ? { label: 'Retry', onClick: () => onAction({ type: 'retry' }) } : undefined };
  if (last?.role === 'assistant' && last.code !== undefined && last.code !== 'ASSISTANT_CANCELLED') return { ...noticeWords(last.text), live: 'alert' };
  return turn.state === 'cancelled' ? { ...noticeWords('Reply cancelled. Your request is kept.'), live: 'status' } : undefined;
}

export function chatNotice(served: Served, { historyNotice, error, onOpenSettings, onRetryHistory }: NoticeContext): ChatNoticeView | undefined {
  return accountNotice(served, onOpenSettings)
    ?? (served.state.turn.state === 'unknown' ? { ...noticeWords(ASSISTANT_UNKNOWN_NOTICE), live: 'alert' } : undefined)
    ?? historyNoticeView(served, historyNotice, onRetryHistory)
    ?? (error ? { ...noticeWords(error), live: 'alert' } : undefined)
    ?? replyNotice(served);
}

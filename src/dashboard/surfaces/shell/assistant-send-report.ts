import { catalogedError } from '../../../models/failures/cataloged-error.js';
import type { useAssistantController } from '../assistant/assistant-controller-model.js';
import { AssistantTurnDeliveryUnknown } from '../assistant/assistant-turn-queue-model.js';
import { FileNotSent, fileProblem } from './assistant-file-model.js';
import type { ComposerDraftPort, ComposerResult } from './composer-model.js';
import type { UnsentFile } from './assistant-panel-model.js';

export type SendProgress = { requested: boolean; result: ComposerResult };
type SendResult = Readonly<{ failure: unknown; progress: SendProgress; shown: boolean; current: boolean }>;
type SendNotices = Readonly<{ notSent: (reason?: string) => void; notSentClosed: () => void }>;
type SendReport = SendNotices & Readonly<{ draft?: ComposerDraftPort; setError: (sentence: string) => void; setUnsentFile: (file: UnsentFile) => void }>;

const SOLVED_BY_SEND: ReadonlySet<string | undefined> = new Set(['ASSISTANT_CONVERSATION_STALE', 'ASSISTANT_ATTACHMENT_UNAVAILABLE']);

export const failureSentence = (cause: unknown) => cause instanceof Error ? cause.message : 'The assistant action failed. Try again.';

function unsentReason(failure: unknown): string | undefined {
  const code = catalogedError(failure)?.code;
  if (code === 'ASSISTANT_MODEL_UNAVAILABLE') return 'Pick another model to send this message';
  return SOLVED_BY_SEND.has(code) ? undefined : failureSentence(failure);
}

export function sendNotices(toast: ReturnType<typeof useAssistantController>['toast'], setError: (sentence: string) => void): SendNotices {
  return {
    notSentClosed: () => {
      toast?.({ tone: 'warning', title: 'Message not sent, open the chat to retry' });
    },
    notSent: reason => {
      toast?.({ tone: 'warning', title: 'Message not sent' });
      if (reason !== undefined) setError(reason);
    },
  };
}

export function reportSend({ failure, progress, shown, current }: SendResult, { notSent, notSentClosed, setError, setUnsentFile, draft }: SendReport): void {
  if (failure instanceof FileNotSent) {
    const problem = fileProblem(failure);
    if (problem.missing && draft) {
      const value = draft.read();
      const files = value.files.map(file => file.id === failure.fileId ? { ...file, missing: true as const } : file);
      draft.retain({ ...value, files });
    } else if (current) setUnsentFile({ id: failure.fileId, ...problem });
    if (current) notSent();
    else notSentClosed();
  } else if (failure instanceof AssistantTurnDeliveryUnknown) {
    if (shown) setError(failureSentence(failure));
  } else if (!current) {
    if (!progress.requested || catalogedError(failure) !== undefined) notSentClosed();
  } else if (failure !== undefined) notSent(unsentReason(failure));
}

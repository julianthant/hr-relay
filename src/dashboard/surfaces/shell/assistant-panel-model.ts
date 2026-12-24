import { ASSISTANT_UNKNOWN_NOTICE, assistantSetupCommand } from '../assistant/assistant-model.js';
import type { useAssistantController } from "../assistant/assistant-controller-model.js";
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranscript } from './assistant-scroll-model.js';
import { importSpreadsheetInWorker } from '../spreadsheets/spreadsheet-import-client.js';
import type { EditableWorkbook } from '../../../rules/spreadsheets/workbook-io.js';
import type { ComposerValue } from './composer-model.js';
import { catalogedError } from '../../../models/failures/cataloged-error.js';
import { FileNotSent, fileProblem, filePreview, type FilePreview, type FileProblem } from './assistant-file-model.js';
import {
  SPREADSHEET_NAME, attachedSources, checkAttachmentType, enqueueUpload, leftOutMark, releaseUploads, uploadFiles,
  type AssistantSendQueue, type AssistantUpload, type SendPress,
} from './assistant-upload-model.js';
import { AssistantTurnDeliveryUnknown } from '../assistant/assistant-turn-queue-model.js';
import { ASSISTANT_ATTACHMENTS_PER_SEND, ASSISTANT_FAILURES, type AssistantDataTarget } from '../../../models/dashboard/assistant.js';

export type AssistantFileStage = { readonly state: 'ready'; readonly source: File } | { readonly state: 'spreadsheet' };
export interface AssistantFile {
  readonly id: string; readonly name: string; readonly status: 'Attached' | 'Updated' | 'Generated'; readonly workbook?: EditableWorkbook; readonly stage?: AssistantFileStage;
  readonly preview?: FilePreview | undefined }
export interface AssistantConversation { readonly id: string; readonly title: string; readonly files: readonly AssistantFile[] }
export interface AssistantConversationPort {
  initial(): AssistantConversation;
  retain?(conversation: AssistantConversation): void;
}
export interface AssistantPorts {
  readonly onAttachFile?: (file?: File) => Promise<AssistantFile | null>;
  readonly onRegisterSpreadsheet?: (file: AssistantFile) => Promise<void>;
}
export async function readAssistantAttachment(file: File): Promise<AssistantFile> {
  const workbook = /\.(xlsx?|csv|tsv)$/i.test(file.name) ? await importSpreadsheetInWorker(file.name, await file.arrayBuffer()) : undefined;
  return { id: crypto.randomUUID(), name: file.name, status: 'Attached', ...(workbook ? { workbook } : {}) };
}
type Served = ReturnType<typeof useAssistantController>;
const SETUP_TEXT_ONLY = 'Assistant setup commands accept text only. Remove attachments before sending.';

function attachmentRefusal(value: Pick<ComposerValue, 'text' | 'files'>): string | undefined {
  if (assistantSetupCommand(value.text) !== undefined && value.files.length > 0) return SETUP_TEXT_ONLY;
  if (attachedSources(value.files).length > ASSISTANT_ATTACHMENTS_PER_SEND) return `Attach at most ${ASSISTANT_ATTACHMENTS_PER_SEND} files to one message.`;
  return undefined;
}

function attachedStage(source: File): AssistantFileStage {
  return SPREADSHEET_NAME.test(source.name) ? { state: 'spreadsheet' } : { state: 'ready', source };
}

const NOT_SENT = 'Message not sent';
const NOT_SENT_CLOSED = 'Message not sent, open the chat to retry';
const SOLVED_BY_SEND: ReadonlySet<string | undefined> = new Set(['ASSISTANT_CONVERSATION_STALE', 'ASSISTANT_ATTACHMENT_UNAVAILABLE']);

export type UnsentFile = FileProblem & { readonly id: string };
type SendProgress = { requested: boolean; dispatched: boolean };
type SendRound = Readonly<{ value: ComposerValue; conversation: AssistantConversation; served: Served; ports: AssistantPorts;
  isCurrent: () => boolean; progress: SendProgress; onReceived: () => void }>;

async function sendQueued(queue: AssistantSendQueue, { value, served, isCurrent, progress, onReceived }: SendRound, first: AssistantUpload, press: SendPress): Promise<AssistantUpload> {
  const tracking = { ...press, checked: {}, onReceived };
  let upload = first;
  let expired: Error | undefined;
  for (;;) {
    const outcome = await enqueueUpload(queue, value, upload, tracking);
    if (outcome.state === 'queued') return upload;
    if (expired !== undefined) throw expired;
    if (outcome.state === 'expired') expired = outcome.cause;
    progress.requested = false;
    upload = await uploadFiles(value.files, served);
    if (!isCurrent()) return upload;
    progress.requested = true;
  }
}

async function sendWork(round: SendRound): Promise<AssistantConversation> {
  const { value, conversation, served, ports, isCurrent, progress } = round;
  const press = { revision: served.queue?.displayedRevision(), atPress: served.queue?.unresolved() };
  const upload = await uploadFiles(value.files, served);
  const next = ({ sent }: AssistantUpload) => ({ ...conversation, files: [...conversation.files, ...sent] });
  for (const file of value.files) if (file.workbook) await ports.onRegisterSpreadsheet?.(file);
  if (!isCurrent()) return next(upload);
  progress.requested = true;
  if (served.queue !== undefined && assistantSetupCommand(value.text) === undefined) {
    const queued = await sendQueued(served.queue, round, upload, press);
    progress.dispatched = progress.requested;
    return next(queued);
  }
  if (served.state.turnQueue?.activeId != null || (served.state.turnQueue?.items.length ?? 0) > 0) throw new Error(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_BUSY);
  served.onAction({ type: 'edit', value: value.text });
  served.onAction({ type: 'send', approvalMode: value.approvalMode, attachments: upload.sent.map(({ id, name }) => ({ id, name })), staged: upload.staged,
    ...(value.worksheet === undefined ? {} : { worksheet: value.worksheet }), ...leftOutMark(upload, value) });
  releaseUploads(value.files);
  progress.dispatched = true;
  return next(upload);
}

const failureSentence = (cause: unknown) => cause instanceof Error ? cause.message : 'The assistant action failed. Try again.';

async function runStop(stop: () => Promise<void>, generation: { readonly current: number }, report: (sentence: string) => void): Promise<void> {
  const identity = generation.current;
  try { await stop(); }
  catch (cause) { if (identity === generation.current) report(failureSentence(cause)); }
}

function usePanelWork(conversationPort: AssistantConversationPort) {
  const [conversation, setConversation] = useState(() => conversationPort.initial());
  useEffect(() => { conversationPort.retain?.(conversation); }, [conversationPort, conversation]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [unsentFile, setUnsentFile] = useState<UnsentFile>();
  const generation = useRef(0);
  const pending = useRef(false);
  useEffect(() => () => { generation.current += 1; }, []);
  async function perform(work: () => Promise<AssistantConversation>, onFailed?: (cause: unknown) => void): Promise<boolean> {
    if (pending.current) return false;
    pending.current = true; setBusy(true); setError(null);
    setUnsentFile(undefined);
    const identity = generation.current;
    let committed = false;
    try { const next = await work(); if (identity !== generation.current) return false; setConversation(next); committed = true; }
    catch (cause) { if (onFailed) onFailed(cause); else if (identity === generation.current) setError(failureSentence(cause)); }
    finally { pending.current = false; if (identity === generation.current) setBusy(false); }
    return committed;
  }
  return { conversation, error, setError, busy, unsentFile, setUnsentFile, generation, perform };
}

type SendResult = Readonly<{ failure: unknown; progress: SendProgress; shown: boolean; current: boolean }>;
type SendReport = Readonly<{ notSent: (reason?: string) => void; notSentClosed: () => void; setError: (sentence: string) => void; setUnsentFile: (file: UnsentFile) => void }>;

function unsentReason(failure: unknown): string | undefined {
  const code = catalogedError(failure)?.code;
  if (code === 'ASSISTANT_MODEL_UNAVAILABLE') return 'Pick another model to send this message';
  return SOLVED_BY_SEND.has(code) ? undefined : failureSentence(failure);
}

function reportSend({ failure, progress, shown, current }: SendResult, { notSent, notSentClosed, setError, setUnsentFile }: SendReport): void {
  if (failure instanceof AssistantTurnDeliveryUnknown) {
    if (shown) setError(failureSentence(failure));
  } else if (!current) {
    if (!progress.requested || catalogedError(failure) !== undefined) notSentClosed();
  } else if (failure instanceof FileNotSent) {
    setUnsentFile({ id: failure.fileId, ...fileProblem(failure) });
    notSent();
  } else if (failure !== undefined) notSent(unsentReason(failure));
}

type OpenTarget = (target: AssistantDataTarget) => void;

function useSteadyOpen(onOpenTarget: OpenTarget | undefined): OpenTarget {
  const latest = useRef(onOpenTarget);
  latest.current = onOpenTarget;
  return useCallback(target => latest.current?.(target), []);
}

export function useAssistantPanel({ conversationPort, ports, served, onOpenTarget }: {
  served: Served; conversationPort: AssistantConversationPort; ports: AssistantPorts; onOpenTarget?: OpenTarget | undefined;
}) {
  const onOpen = useSteadyOpen(onOpenTarget);
  const { conversation, error, setError, busy, unsentFile, setUnsentFile, generation, perform } = usePanelWork(conversationPort);
  const scrolling = useTranscript();
  const [stoppingId, setStoppingId] = useState<string>();
  const currentAuthority = useRef(served.authorityKey); currentAuthority.current = served.authorityKey;
  const notSentClosed = () => { served.toast?.({ tone: 'warning', title: NOT_SENT_CLOSED }); };
  const notSent = (reason?: string) => {
    served.toast?.({ tone: 'warning', title: NOT_SENT });
    if (reason !== undefined) setError(reason);
  };
  function refuseAttachments(value: Pick<ComposerValue, 'text' | 'files'>) {
    const refusal = attachmentRefusal(value);
    if (refusal !== undefined) notSent(refusal);
    return refusal !== undefined;
  }
  async function attachFile(file?: File): Promise<AssistantFile | null> {
    if (assistantSetupCommand(served.state.draft) !== undefined) throw new Error(SETUP_TEXT_ONLY);
    checkAttachmentType(file);
    const attached = await ports.onAttachFile?.(file) ?? null;
    return attached === null || file === undefined ? attached : { ...attached, stage: attachedStage(file), preview: await filePreview(file) };
  }
  async function send(value: ComposerValue, onReceived?: () => void) {
    if (refuseAttachments(value)) return false;
    const identity = generation.current, authority = currentAuthority.current;
    const progress = { requested: false, dispatched: false };
    const isShown = () => identity === generation.current;
    const isCurrent = () => isShown() && authority === currentAuthority.current;
    const received = () => {
      releaseUploads(value.files);
      if (isShown()) setError(shown => shown === ASSISTANT_UNKNOWN_NOTICE ? null : shown);
      onReceived?.();
    };
    const failures: unknown[] = [];
    await perform(() => sendWork({ value, conversation, served, ports, isCurrent, progress, onReceived: received }), cause => { failures.push(cause); });
    reportSend({ failure: failures[0], progress, shown: isShown(), current: isCurrent() }, { notSent, notSentClosed, setError, setUnsentFile });
    return progress.dispatched;
  }
  const changeQueue = (work: () => Promise<void>) => perform(async () => { await work(); return conversation; });
  return { conversation, error, busy, onOpen, unsentFile, stoppingId, refuseAttachments, attachFile, ...scrolling, send, changeQueue,
    stopTurn: (activeId: string, stop: () => Promise<void>) => {
      setStoppingId(activeId);
      return runStop(stop, generation, sentence => {
        setStoppingId(undefined);
        setError(sentence);
      });
    },
  };
}

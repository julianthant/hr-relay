import { ASSISTANT_UNKNOWN_NOTICE, assistantSetupCommand } from '../assistant/assistant-model.js';
import type { useAssistantController } from "../assistant/assistant-controller-model.js";
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranscript } from './assistant-scroll-model.js';
import { importSpreadsheetInWorker } from '../spreadsheets/spreadsheet-import-client.js';
import type { EditableWorkbook } from '../../../rules/spreadsheets/workbook-io.js';
import type { ComposerDraftPort, ComposerResult, ComposerValue } from './composer-model.js';
import { filePreview, type FilePreview, type FileProblem } from './assistant-file-model.js';
import {
  attachedSources, attachedStage, checkAttachmentType, enqueueUpload, leftOutMark, releaseUploads, uploadFiles, uploadForSend,
  type AssistantSendQueue, type AssistantUpload, type SendPress,
} from './assistant-upload-model.js';
import { failureSentence, reportSend, sendNotices, type SendProgress } from './assistant-send-report.js';
import { ASSISTANT_ATTACHMENTS_PER_SEND, ASSISTANT_FAILURES, type AssistantDataTarget } from '../../../models/dashboard/assistant.js';

export type AssistantFileStage = { readonly state: 'ready'; readonly source: File } | { readonly state: 'spreadsheet' };
export interface AssistantFile {
  readonly id: string; readonly name: string; readonly status: 'Attached' | 'Updated' | 'Generated'; readonly workbook?: EditableWorkbook; readonly stage?: AssistantFileStage;
  readonly missing?: true; readonly preview?: FilePreview | undefined }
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

export type UnsentFile = FileProblem & { readonly id: string };
type SendRound = Readonly<{ value: ComposerValue; conversation: AssistantConversation; served: Served; ports: AssistantPorts;
  canDispatch: () => boolean; progress: SendProgress; onReceived: () => void }>;

async function sendQueued(queue: AssistantSendQueue, { value, served, canDispatch, progress, onReceived }: SendRound, first: AssistantUpload,
  press: SendPress): Promise<AssistantUpload | undefined> {
  const tracking = { ...press, checked: {}, onReceived, canDispatch };
  let upload: AssistantUpload | undefined = first;
  let expired: Error | undefined;
  while (upload !== undefined && canDispatch()) {
    progress.requested = true;
    const outcome = await enqueueUpload(queue, value, upload, tracking);
    if (outcome.state === 'held') {
      progress.requested = false;
      return undefined;
    }
    if (outcome.state !== 'expired') {
      if (outcome.state === 'queued') progress.result = 'settled';
      return upload;
    }
    if (expired !== undefined) throw expired;
    expired = outcome.cause;
    progress.requested = false;
    upload = await uploadFiles(value.files, served, canDispatch);
  }
  return undefined;
}

function dispatchDirect({ served, value, progress, onReceived }: SendRound, upload: AssistantUpload): void {
  if (served.state.turnQueue?.activeId != null || (served.state.turnQueue?.items.length ?? 0) > 0) throw new Error(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_BUSY);
  served.onAction({ type: 'edit', value: value.text });
  const onDispatch = () => {
    progress.result = 'waiting';
    releaseUploads(value.files);
    return onReceived;
  };
  served.onAction({ type: 'send', onDispatch, approvalMode: value.approvalMode, attachments: upload.sent.map(({ id, name }) => ({ id, name })), staged: upload.staged,
    ...(value.worksheet === undefined ? {} : { worksheet: value.worksheet }), ...leftOutMark(value) });
}

async function sendWork(round: SendRound): Promise<AssistantConversation> {
  const { value, conversation, served, ports, canDispatch, progress } = round;
  if (!canDispatch()) return conversation;
  const press = { revision: served.queue?.displayedRevision(), atPress: served.queue?.unresolved() };
  const { upload, reconciled } = await uploadForSend(value, served, { ...press, onReceived: round.onReceived, canDispatch });
  if (upload === undefined) return conversation;
  const next = ({ sent }: AssistantUpload) => ({ ...conversation, files: [...conversation.files, ...sent] });
  if (reconciled !== undefined) {
    progress.requested = true;
    if (reconciled === 'queued') progress.result = 'settled';
    return next(upload);
  }
  for (const file of value.files) {
    if (!canDispatch()) return conversation;
    if (file.workbook) await ports.onRegisterSpreadsheet?.(file);
  }
  if (!canDispatch()) return conversation;
  if (served.queue !== undefined && assistantSetupCommand(value.text) === undefined) {
    const queued = await sendQueued(served.queue, round, upload, press);
    return queued === undefined ? conversation : next(queued);
  }
  progress.requested = true;
  dispatchDirect(round, upload);
  return next(upload);
}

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

type OpenTarget = (target: AssistantDataTarget) => void;

function useSteadyOpen(onOpenTarget: OpenTarget | undefined): OpenTarget {
  const latest = useRef(onOpenTarget);
  latest.current = onOpenTarget;
  return useCallback(target => latest.current?.(target), []);
}

export function useAssistantPanel({ conversationPort, ports, served, onOpenTarget, draft }: {
  draft?: ComposerDraftPort;
  served: Served; conversationPort: AssistantConversationPort; ports: AssistantPorts; onOpenTarget?: OpenTarget | undefined;
}) {
  const onOpen = useSteadyOpen(onOpenTarget);
  const { conversation, error, setError, busy, unsentFile, setUnsentFile, generation, perform } = usePanelWork(conversationPort);
  const scrolling = useTranscript();
  const [stoppingId, setStoppingId] = useState<string>();
  const current = useRef(served);
  current.current = served;
  const { notSent, notSentClosed } = sendNotices(served.toast, setError);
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
  async function send(value: ComposerValue, onReceived?: () => void): Promise<ComposerResult> {
    if (refuseAttachments(value)) return 'stopped';
    const identity = generation.current, authority = served.authorityKey;
    const progress: SendProgress = { requested: false, result: 'stopped' };
    const isShown = () => identity === generation.current;
    const isCurrent = () => isShown() && authority === current.current.authorityKey;
    const canDispatch = () => isCurrent() && current.current.canCompose && served.canDispatch();
    const received = () => {
      releaseUploads(value.files);
      if (isShown()) setError(shown => shown === ASSISTANT_UNKNOWN_NOTICE ? null : shown);
      onReceived?.();
    };
    const failures: unknown[] = [];
    await perform(() => sendWork({ value, conversation, served, ports, canDispatch, progress, onReceived: received }), cause => { failures.push(cause); });
    reportSend({ failure: failures[0], progress, shown: isShown(), current: isCurrent() }, { notSent, notSentClosed, setError, setUnsentFile, draft });
    return progress.result;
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

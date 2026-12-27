import { ASSISTANT_UNKNOWN_NOTICE, assistantSetupCommand } from '../assistant/assistant-model.js';
import type { useAssistantController } from "../assistant/assistant-controller-model.js";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useTranscript } from './assistant-scroll-model.js';
import { importSpreadsheetInWorker } from '../spreadsheets/spreadsheet-import-client.js';
import type { EditableWorkbook } from '../../../rules/spreadsheets/workbook-io.js';
import type { ComposerDraftPort, ComposerReceipt, ComposerResult, ComposerValue } from './composer-model.js';
import { filePreview, type FilePreview, type FileProblem } from './assistant-file-model.js';
import {
  attachedSources, attachedStage, checkAttachmentType, enqueueUpload, leftOutMark, releaseUploads, uploadFiles,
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
  initial(this: void): AssistantConversation;
  subscribe?(this: void, listener: () => void): () => void;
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
type SendRound = Readonly<{ value: ComposerValue; served: Served; ports: AssistantPorts;
  isCurrent: () => boolean; progress: SendProgress; onReceived: (upload: AssistantUpload, queued?: boolean) => boolean }>;

async function sendQueued(queue: AssistantSendQueue, { value, served, isCurrent, progress, onReceived }: SendRound, first: AssistantUpload, press: SendPress): Promise<void> {
  const checked = {};
  let upload = first;
  let expired: Error | undefined;
  for (;;) {
    const submitted = upload;
    const outcome = await enqueueUpload(queue, value, submitted, { ...press, checked, isCurrent, onReceived: () => onReceived(submitted) });
    if (outcome.state !== 'expired') {
      if (outcome.state === 'queued' && onReceived(submitted, true)) progress.result = 'settled';
      return;
    }
    if (expired !== undefined) throw expired;
    expired = outcome.cause;
    progress.requested = false;
    const refreshed = await uploadFiles(value.files, served, isCurrent);
    if (!refreshed || !isCurrent()) return;
    upload = refreshed;
    progress.requested = true;
  }
}

async function sendWork(round: SendRound): Promise<void> {
  const { value, served, ports, isCurrent, progress } = round;
  const press = { revision: served.queue?.displayedRevision(), atPress: served.queue?.unresolved() };
  const upload = await uploadFiles(value.files, served, isCurrent);
  if (!upload) return;
  for (const file of value.files) {
    if (!isCurrent()) return;
    if (file.workbook) await ports.onRegisterSpreadsheet?.(file);
  }
  if (!isCurrent()) return;
  progress.requested = true;
  if (served.queue !== undefined && assistantSetupCommand(value.text) === undefined) {
    return sendQueued(served.queue, round, upload, press);
  }
  const queue = served.state.turnQueue;
  if (queue && (queue.activeId !== null || queue.items.length)) throw new Error(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_BUSY);
  served.onAction({ type: 'edit', value: value.text });
  const onDispatch = () => {
    progress.result = 'waiting';
    releaseUploads(value.files);
    return () => round.onReceived(upload);
  };
  served.onAction({ type: 'send', onDispatch, approvalMode: value.approvalMode, attachments: upload.sent.map(({ id, name }) => ({ id, name })), staged: upload.staged,
    ...(value.worksheet === undefined ? {} : { worksheet: value.worksheet }), ...leftOutMark(value) });
}

async function runStop(stop: () => Promise<void>, generation: { readonly current: number }, report: (sentence: string) => void): Promise<void> {
  const identity = generation.current;
  try { await stop(); }
  catch (cause) { if (identity === generation.current) report(failureSentence(cause)); }
}

const noSubscription = () => () => {};

function usePanelWork(conversationPort: AssistantConversationPort, draft?: ComposerDraftPort) {
  const local = useMemo(() => ({ current: conversationPort.initial() }), [conversationPort]);
  const [, refresh] = useState(0);
  const conversation = useSyncExternalStore(conversationPort.subscribe ?? noSubscription,
    conversationPort.subscribe ? conversationPort.initial : () => local.current);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [unsentFile, setUnsentFile] = useState<UnsentFile>();
  const currentPort = useRef({ conversationPort, draft });
  currentPort.current = { conversationPort, draft };
  const generation = useRef(0);
  const pending = useRef(false);
  useEffect(() => () => { generation.current += 1; }, []);
  async function perform(work: () => Promise<void>, onFailed?: (cause: unknown) => void): Promise<boolean> {
    if (pending.current) return false;
    pending.current = true; setBusy(true); setError(null);
    setUnsentFile(undefined);
    const identity = generation.current;
    let committed = false;
    try {
      await work();
      committed = identity === generation.current;
    }
    catch (cause) { if (onFailed) onFailed(cause); else if (identity === generation.current) setError(failureSentence(cause)); }
    finally { pending.current = false; if (identity === generation.current) setBusy(false); }
    return committed;
  }
  const shown = (identity: number) => identity === generation.current && currentPort.current.conversationPort === conversationPort && currentPort.current.draft === draft;
  function retain(sent: readonly AssistantFile[], identity: number) {
    const latest = conversationPort.retain ? conversationPort.initial() : local.current;
    const files = new Map([...latest.files, ...sent].map(file => [file.id, file]));
    const next = { ...latest, files: [...files.values()] };
    conversationPort.retain?.(next);
    if (!conversationPort.subscribe && shown(identity)) {
      local.current = next;
      refresh(version => version + 1);
    }
  }
  return { conversation, retain, error, setError, busy, unsentFile, setUnsentFile, generation, shown, perform };
}

type OpenTarget = (target: AssistantDataTarget) => void;

function useSteadyOpen(onOpenTarget: OpenTarget | undefined): OpenTarget {
  const latest = useRef(onOpenTarget);
  latest.current = onOpenTarget;
  return useCallback(target => latest.current?.(target), []);
}

export function useAssistantPanel({ conversationPort, ports, served, onOpenTarget, draft }: {
  draft?: ComposerDraftPort; served: Served; conversationPort: AssistantConversationPort; ports: AssistantPorts; onOpenTarget?: OpenTarget | undefined;
}) {
  const onOpen = useSteadyOpen(onOpenTarget);
  const { conversation, retain, error, setError, busy, unsentFile, setUnsentFile, generation, shown, perform } = usePanelWork(conversationPort, draft);
  const [stoppingId, setStoppingId] = useState<string>();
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
  async function send(value: ComposerValue, onReceived?: ComposerReceipt): Promise<ComposerResult> {
    if (onReceived?.blocked?.() || refuseAttachments(value)) return 'stopped';
    const identity = generation.current;
    const progress: SendProgress = { requested: false, result: 'stopped' };
    const isShown = () => shown(identity);
    const isCurrent = () => isShown() && !onReceived?.blocked?.() && served.canDispatch(value.files.length === 0);
    let committed = false;
    const received = (upload: AssistantUpload, queued = false): boolean => {
      if (committed || !served.acceptReceipt(() => received(upload), onReceived?.hold)) return false;
      committed = true;
      if (upload.sent.length) retain(upload.sent, identity);
      if (queued) return true;
      releaseUploads(value.files);
      if (isShown()) setError(error => error === ASSISTANT_UNKNOWN_NOTICE ? null : error);
      onReceived?.();
      return true;
    };
    const failures: unknown[] = [];
    await perform(() => sendWork({ value, served, ports, isCurrent, progress, onReceived: received }), cause => { failures.push(cause); });
    reportSend({ failure: failures[0], progress, shown: isShown(), current: isCurrent() }, { notSent, notSentClosed, setError, setUnsentFile, draft });
    return progress.result;
  }
  return { conversation, error, busy, onOpen, unsentFile, stoppingId, refuseAttachments, attachFile, ...useTranscript(), send, changeQueue: (work: () => Promise<void>) => perform(work),
    stopTurn: (activeId: string, stop: () => Promise<void>) => {
      setStoppingId(activeId);
      return runStop(stop, generation, sentence => {
        setStoppingId(undefined);
        setError(sentence);
      });
    },
  };
}

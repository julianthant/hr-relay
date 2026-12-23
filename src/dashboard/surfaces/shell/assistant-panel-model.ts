import { assistantSetupCommand } from '../assistant/assistant-model.js';
import type { useAssistantController } from "../assistant/assistant-controller-model.js";
import { useEffect, useRef, useState } from 'react';
import { importSpreadsheetInWorker } from '../spreadsheets/spreadsheet-import-client.js';
import type { EditableWorkbook } from '../../../rules/spreadsheets/workbook-io.js';
import type { ComposerValue } from './composer-model.js';
import {
  SPREADSHEET_NAME, attachedSources, checkAttachmentType, enqueueUpload, leftOutMark, releaseUploads, uploadFiles, type AssistantSendQueue, type AssistantUpload,
} from './assistant-upload-model.js';
import { ASSISTANT_ATTACHMENTS_PER_SEND, ASSISTANT_FAILURES } from '../../../models/dashboard/assistant.js';

export type AssistantFileStage = { readonly state: 'ready'; readonly source: File } | { readonly state: 'spreadsheet' };
export interface AssistantFile { readonly id: string; readonly name: string; readonly status: 'Attached' | 'Updated' | 'Generated'; readonly workbook?: EditableWorkbook; readonly stage?: AssistantFileStage }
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

type SendProgress = { requested: boolean; dispatched: boolean };
type SendRound = Readonly<{ value: ComposerValue; conversation: AssistantConversation; served: Served; ports: AssistantPorts; isCurrent: () => boolean; progress: SendProgress }>;

async function sendQueued(queue: AssistantSendQueue, { value, served, isCurrent, progress }: SendRound, first: AssistantUpload, revision: number | undefined): Promise<AssistantUpload> {
  const revisions = { revision, checked: {} };
  let upload = first;
  let expired = false;
  for (;;) {
    const { state } = await enqueueUpload(queue, value, upload, revisions);
    if (state === 'queued') return upload;
    if (expired) throw new Error('Files expired. Send again.');
    expired = state === 'expired';
    progress.requested = false;
    upload = await uploadFiles(value.files, served);
    if (!isCurrent()) return upload;
    progress.requested = true;
  }
}

async function sendWork(round: SendRound): Promise<AssistantConversation> {
  const { value, conversation, served, ports, isCurrent, progress } = round;
  const revision = served.queue?.displayedRevision();
  const upload = await uploadFiles(value.files, served);
  const next = ({ sent }: AssistantUpload) => ({ ...conversation, files: [...conversation.files, ...sent] });
  for (const file of value.files) if (file.workbook) await ports.onRegisterSpreadsheet?.(file);
  if (!isCurrent()) return next(upload);
  progress.requested = true;
  if (served.queue !== undefined && assistantSetupCommand(value.text) === undefined) {
    const queued = await sendQueued(served.queue, round, upload, revision);
    progress.dispatched = progress.requested;
    return next(queued);
  }
  if (served.state.turnQueue?.activeId != null || (served.state.turnQueue?.items.length ?? 0) > 0) throw new Error(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_BUSY);
  served.onAction({ type: 'edit', value: value.text });
  served.onAction({ type: 'send', approvalMode: value.approvalMode, attachments: upload.sent.map(({ id, name }) => ({ id, name })), staged: upload.staged,
    ...(value.worksheet === undefined ? {} : { worksheet: value.worksheet }), ...leftOutMark(upload) });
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

function useTranscript() {
  const transcript = useRef<HTMLDivElement>(null);
  const [showLatest, setShowLatest] = useState(false);
  function latest() {
    const element = transcript.current;
    if (element) element.scrollTop = element.scrollHeight;
    setShowLatest(false);
  }
  function onScroll() {
    const element = transcript.current;
    if (element) setShowLatest(element.scrollHeight - element.clientHeight - element.scrollTop >= 48);
  }
  return { transcript, showLatest, latest, onScroll };
}

export function useAssistantPanel({ conversationPort, ports, served }: { served: Served; conversationPort: AssistantConversationPort; ports: AssistantPorts }) {
  const [conversation, setConversation] = useState(() => conversationPort.initial());
  useEffect(() => { conversationPort.retain?.(conversation); }, [conversationPort, conversation]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const scrolling = useTranscript();
  const generation = useRef(0);
  const pending = useRef(false);
  const currentAuthority = useRef(served.authorityKey); currentAuthority.current = served.authorityKey;
  useEffect(() => () => { generation.current += 1; }, []);
  async function perform(work: () => Promise<AssistantConversation>): Promise<boolean> {
    if (pending.current) return false;
    pending.current = true; setBusy(true); setError(null);
    const identity = generation.current;
    let committed = false;
    try { const next = await work(); if (identity !== generation.current) return false; setConversation(next); committed = true; }
    catch (cause) { if (identity === generation.current) setError(failureSentence(cause)); }
    finally { pending.current = false; if (identity === generation.current) setBusy(false); }
    return committed;
  }
  function refuseAttachments(value: Pick<ComposerValue, 'text' | 'files'>) {
    const refusal = attachmentRefusal(value);
    if (refusal !== undefined) setError(refusal);
    return refusal !== undefined;
  }
  async function attachFile(file?: File): Promise<AssistantFile | null> {
    if (assistantSetupCommand(served.state.draft) !== undefined) {
      setError(SETUP_TEXT_ONLY);
      return null;
    }
    checkAttachmentType(file);
    const attached = await ports.onAttachFile?.(file) ?? null;
    return attached === null || file === undefined ? attached : { ...attached, stage: attachedStage(file) };
  }
  async function send(value: ComposerValue) {
    if (refuseAttachments(value)) return false;
    const identity = generation.current, authority = currentAuthority.current;
    const progress = { requested: false, dispatched: false };
    const isCurrent = () => identity === generation.current && authority === currentAuthority.current;
    await perform(() => sendWork({ value, conversation, served, ports, isCurrent, progress }));
    if (!progress.requested && !isCurrent()) served.toast?.({ tone: 'warning', title: 'Message not sent. Open the chat and send it again.' });
    return progress.dispatched;
  }
  const changeQueue = (work: () => Promise<void>) => perform(async () => { await work(); return conversation; });
  return { conversation, error, busy, refuseAttachments, attachFile, ...scrolling, send, changeQueue,
    stopTurn: (stop: () => Promise<void>) => runStop(stop, generation, setError),
    newChat: () => { generation.current += 1; setConversation({ id: crypto.randomUUID(), title: 'New chat', files: [] }); },
  };
}

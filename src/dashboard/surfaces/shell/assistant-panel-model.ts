import { assistantSetupCommand } from '../assistant/assistant-model.js';
import type { useAssistantController } from "../assistant/assistant-controller-model.js";
import { useEffect, useRef, useState } from 'react';
import { useTranscript } from './assistant-scroll-model.js';
import { importSpreadsheetInWorker } from '../spreadsheets/spreadsheet-import-client.js';
import type { EditableWorkbook } from '../../../rules/spreadsheets/workbook-io.js';
import type { ComposerValue } from './composer-model.js';
import { catalogedError, CatalogedError } from '../../../models/failures/cataloged-error.js';
import { FileNotSent, fileProblem, filePreview, type FilePreview, type FileProblem } from './assistant-file-model.js';
import { isDeliveryUnknown } from '../assistant/assistant-turn-queue-model.js';
import { ASSISTANT_ATTACHMENT_TYPES, ASSISTANT_ATTACHMENTS_PER_SEND, ASSISTANT_FAILURES, type AssistantAttachmentMediaType } from '../../../models/dashboard/assistant.js';

export type AssistantFileStage = { readonly state: 'ready'; readonly source: File } | { readonly state: 'spreadsheet' };
export interface AssistantFile {
  readonly id: string; readonly name: string; readonly status: 'Attached' | 'Updated' | 'Generated'; readonly workbook?: EditableWorkbook; readonly stage?: AssistantFileStage;
  readonly preview?: FilePreview | undefined }
const SPREADSHEET_NAME = /\.(xlsx?|csv|tsv)$/i;
function attachmentType(name: string): { mediaType: AssistantAttachmentMediaType; maxBytes: number } | undefined {
  const extension = /\.([^.]+)$/u.exec(name)?.[1]?.toLowerCase();
  for (const [mediaType, type] of Object.entries(ASSISTANT_ATTACHMENT_TYPES) as [AssistantAttachmentMediaType, typeof ASSISTANT_ATTACHMENT_TYPES[AssistantAttachmentMediaType]][])
    if (extension !== undefined && (type.extensions as readonly string[]).includes(extension)) return { mediaType, maxBytes: type.maxBytes };
  return undefined;
}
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
const uploads = new WeakMap<File, string>();
const uploadSources = (files: readonly AssistantFile[]) => files.flatMap(({ id, stage }) => stage?.state === 'ready' ? [{ id, source: stage.source }] : []);
const SETUP_TEXT_ONLY = 'Assistant setup commands accept text only. Remove attachments before sending.';

function attachmentRefusal(value: Pick<ComposerValue, 'text' | 'files'>): string | undefined {
  if (assistantSetupCommand(value.text) !== undefined && value.files.length > 0) return SETUP_TEXT_ONLY;
  if (uploadSources(value.files).length > ASSISTANT_ATTACHMENTS_PER_SEND) return `Attach at most ${ASSISTANT_ATTACHMENTS_PER_SEND} files to one message.`;
  return undefined;
}

function checkAttachmentType(file: File | undefined): void {
  if (file === undefined || SPREADSHEET_NAME.test(file.name)) return;
  const type = attachmentType(file.name);
  if (type === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_UNSUPPORTED);
  if (file.size > type.maxBytes) throw new Error(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_TOO_LARGE);
}

function attachedStage(source: File): AssistantFileStage {
  return SPREADSHEET_NAME.test(source.name) ? { state: 'spreadsheet' } : { state: 'ready', source };
}

function releaseUploads(files: readonly AssistantFile[]): void {
  for (const { source } of uploadSources(files)) uploads.delete(source);
}

async function uploadAttachment(source: File, served: Served): Promise<string> {
  const held = uploads.get(source);
  if (held !== undefined) return held;
  const { name } = source;
  const type = attachmentType(name);
  if (type === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_UNSUPPORTED);
  const bytes = await source.arrayBuffer().catch((cause: unknown) => {
    throw new Error(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_UNAVAILABLE, { cause });
  });
  const result = await served.stageAttachment({ name, mediaType: type.mediaType, bytes: new Uint8Array(bytes) }).catch((cause: unknown) => {
    throw new Error('Could not attach the file. Try again.', { cause });
  });
  if (result.state === 'refused') throw new Error(ASSISTANT_FAILURES[result.code]);
  uploads.set(source, result.attachment.id);
  return result.attachment.id;
}

async function uploadAll(files: readonly AssistantFile[], served: Served): Promise<string[]> {
  const staged: string[] = [];
  for (const { id, source } of uploadSources(files)) staged.push(await uploadAttachment(source, served).catch((cause: unknown) => { throw new FileNotSent(id, cause); }));
  return staged;
}

const RELEASING_REFUSALS: ReadonlySet<string | undefined> = new Set(['ASSISTANT_ATTACHMENT_UNAVAILABLE', 'ASSISTANT_EARLIER_MESSAGE_RECEIVED']);

async function enqueueWork(queue: NonNullable<Served['queue']>, value: ComposerValue, staged: string[], revision: number | undefined): Promise<void> {
  const spreadsheets = value.files.filter(file => file.workbook !== undefined).map(file => file.id);
  try {
    await queue.enqueue(value.text, value.approvalMode, staged, { revision, spreadsheets, worksheet: value.worksheet });
  } catch (error) {
    const code = catalogedError(error)?.code;
    if (RELEASING_REFUSALS.has(code)) releaseUploads(value.files);
    if (code === 'ASSISTANT_EARLIER_MESSAGE_RECEIVED') return;
    if (code === 'ASSISTANT_ATTACHMENT_UNAVAILABLE') throw new CatalogedError(code, { disposition: 'refused', retryable: true, wireText: 'catalog' }, 'Files expired. Send again.', { cause: error });
    throw error;
  }
}

export type UnsentFile = FileProblem & { readonly id: string };
type SendProgress = { requested: boolean; dispatched: boolean };
type SendRound = Readonly<{ value: ComposerValue; conversation: AssistantConversation; served: Served; ports: AssistantPorts; isCurrent: () => boolean; progress: SendProgress }>;

async function sendWork({ value, conversation, served, ports, isCurrent, progress }: SendRound): Promise<AssistantConversation> {
  const revision = served.queue?.displayedRevision();
  const attachments = value.files.map(file => ({ id: file.id, name: file.name }));
  const next = { ...conversation, files: [...conversation.files, ...value.files.map(file => ({ ...file, preview: undefined }))] };
  const staged = await uploadAll(value.files, served);
  for (const file of value.files) if (file.workbook) await ports.onRegisterSpreadsheet?.(file);
  if (!isCurrent()) return next;
  progress.requested = true;
  if (served.queue !== undefined && assistantSetupCommand(value.text) === undefined) {
    await enqueueWork(served.queue, value, staged, revision);
    releaseUploads(value.files);
    progress.dispatched = true;
    return next;
  }
  if (served.state.turnQueue?.activeId != null || (served.state.turnQueue?.items.length ?? 0) > 0) throw new Error(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_BUSY);
  served.onAction({ type: 'edit', value: value.text });
  served.onAction({ type: 'send', approvalMode: value.approvalMode, attachments, staged, ...(value.worksheet === undefined ? {} : { worksheet: value.worksheet }) });
  releaseUploads(value.files);
  progress.dispatched = true;
  return next;
}

const failureSentence = (cause: unknown) => cause instanceof Error ? cause.message : 'The assistant action failed. Try again.';

async function runStop(stop: () => Promise<void>, generation: { readonly current: number }, report: (sentence: string) => void): Promise<void> {
  const identity = generation.current;
  try { await stop(); }
  catch (cause) { if (identity === generation.current) report(failureSentence(cause)); }
}

export function useAssistantPanel({ conversationPort, ports, served }: { served: Served; conversationPort: AssistantConversationPort; ports: AssistantPorts }) {
  const [conversation, setConversation] = useState(() => conversationPort.initial());
  useEffect(() => { conversationPort.retain?.(conversation); }, [conversationPort, conversation]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [unsentFile, setUnsentFile] = useState<UnsentFile>();
  const scrolling = useTranscript();
  const generation = useRef(0);
  const pending = useRef(false);
  const currentAuthority = useRef(served.authorityKey); currentAuthority.current = served.authorityKey;
  useEffect(() => () => { generation.current += 1; }, []);
  async function perform(work: () => Promise<AssistantConversation>, onFailed?: (cause: unknown) => void): Promise<boolean> {
    if (pending.current) return false;
    pending.current = true; setBusy(true); setError(null); setUnsentFile(undefined);
    const identity = generation.current;
    let committed = false;
    try { const next = await work(); if (identity !== generation.current) return false; setConversation(next); committed = true; }
    catch (cause) { if (onFailed) onFailed(cause); else if (identity === generation.current) setError(failureSentence(cause)); }
    finally { pending.current = false; if (identity === generation.current) setBusy(false); }
    return committed;
  }
  const notSent = (description: string | undefined) => served.toast?.({ tone: 'warning', title: 'Message not sent', description });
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
  async function send(value: ComposerValue) {
    if (refuseAttachments(value)) return false;
    const identity = generation.current, authority = currentAuthority.current;
    const progress = { requested: false, dispatched: false };
    const isShown = () => identity === generation.current;
    const isCurrent = () => isShown() && authority === currentAuthority.current;
    const failures: unknown[] = [];
    await perform(() => sendWork({ value, conversation, served, ports, isCurrent, progress }), cause => { failures.push(cause); });
    const [failure] = failures;
    if (isDeliveryUnknown(failure)) {
      if (isShown()) setError(failureSentence(failure));
    } else if (!isCurrent()) {
      if (!progress.requested || catalogedError(failure) !== undefined) notSent('Open the chat and send it again.');
    } else if (failure instanceof FileNotSent) {
      setUnsentFile({ id: failure.fileId, ...fileProblem(failure) });
      notSent(undefined);
    } else if (failure !== undefined) notSent(failureSentence(failure));
    return progress.dispatched;
  }
  const changeQueue = (work: () => Promise<void>) => perform(async () => { await work(); return conversation; });
  return { conversation, error, busy, unsentFile, refuseAttachments, attachFile, ...scrolling, send, changeQueue,
    stopTurn: (stop: () => Promise<void>) => runStop(stop, generation, setError),
    newChat: () => { generation.current += 1; setConversation({ id: crypto.randomUUID(), title: 'New chat', files: [] }); },
  };
}

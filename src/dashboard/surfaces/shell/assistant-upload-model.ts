import type { useAssistantController } from '../assistant/assistant-controller-model.js';
import type { CheckedQueue } from '../assistant/assistant-turn-queue-model.js';
import { FILE_MISSING, FILE_UNREADABLE, FileNotSent } from './assistant-file-model.js';
import type { AssistantFile, AssistantFileStage } from './assistant-panel-model.js';
import type { ComposerValue } from './composer-model.js';
import { catalogedError } from '../../../models/failures/cataloged-error.js';
import { ASSISTANT_ATTACHMENT_TYPES, ASSISTANT_FAILURES, type AssistantAttachmentMediaType } from '../../../models/dashboard/assistant.js';

type Served = ReturnType<typeof useAssistantController>;
export type AssistantSendQueue = NonNullable<Served['queue']>;
export type AssistantUpload = Readonly<{ staged: string[]; sent: readonly AssistantFile[] }>;

const SPREADSHEET_NAME = /\.(xlsx?|csv|tsv)$/i;
function attachmentType(name: string): { mediaType: AssistantAttachmentMediaType; maxBytes: number } | undefined {
  const extension = /\.([^.]+)$/u.exec(name)?.[1]?.toLowerCase();
  for (const [mediaType, type] of Object.entries(ASSISTANT_ATTACHMENT_TYPES) as [AssistantAttachmentMediaType, typeof ASSISTANT_ATTACHMENT_TYPES[AssistantAttachmentMediaType]][])
    if (extension !== undefined && (type.extensions as readonly string[]).includes(extension)) return { mediaType, maxBytes: type.maxBytes };
  return undefined;
}

const uploads = new WeakMap<File, string>();
const RELEASING_REFUSALS: ReadonlySet<string> = new Set(['ASSISTANT_ATTACHMENT_UNAVAILABLE', 'ASSISTANT_EARLIER_MESSAGE_RECEIVED']);
export const attachedSources = (files: readonly AssistantFile[]) => files.flatMap(({ stage }) => stage?.state === 'ready' ? [stage.source] : []);
export const leftOutMark = ({ fileLeftOut }: ComposerValue) => fileLeftOut ? { attachmentsLeftOut: true as const } : {};

export function checkAttachmentType(file: File | undefined): void {
  if (file === undefined || SPREADSHEET_NAME.test(file.name)) return;
  const type = attachmentType(file.name);
  if (type === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_UNSUPPORTED);
  if (file.size > type.maxBytes) throw new Error(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_TOO_LARGE);
}

export function releaseUploads(files: readonly AssistantFile[]): void {
  for (const source of attachedSources(files)) uploads.delete(source);
}

async function readBytes(source: File): Promise<ArrayBuffer> {
  try {
    return await source.arrayBuffer();
  } catch (cause) {
    const missing = cause instanceof DOMException && cause.name === 'NotFoundError';
    throw new Error(missing ? FILE_MISSING : FILE_UNREADABLE, { cause });
  }
}

async function uploadFile(source: File, read: ArrayBuffer, served: Served): Promise<string> {
  const { name } = source;
  const type = attachmentType(name);
  if (type === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_UNSUPPORTED);
  const result = await served.stageAttachment({ name, mediaType: type.mediaType, bytes: new Uint8Array(read) }).catch((cause: unknown) => {
    throw new Error('Could not attach the file. Try again.', { cause });
  });
  if (result.state === 'refused') throw new Error(ASSISTANT_FAILURES[result.code]);
  uploads.set(source, result.attachment.id);
  return result.attachment.id;
}

function regularAttachments(files: readonly AssistantFile[]) {
  return files.flatMap(({ id, stage }) => stage?.state === 'ready'
    ? [{ id, source: stage.source, cached: uploads.get(stage.source) }] : []);
}

export async function uploadFiles(files: readonly AssistantFile[], served: Served, canDispatch: () => boolean): Promise<AssistantUpload | undefined> {
  if (!canDispatch()) return undefined;
  const staged: string[] = [], checked: { source: File; id: string; read: ArrayBuffer | string }[] = [];
  for (const { id, source, cached } of regularAttachments(files)) {
    const bytes = await readBytes(source).catch((cause: unknown) => { throw new FileNotSent(id, cause); });
    checked.push({ id, source, read: cached ?? bytes });
  }
  for (const { id, source, read } of checked) {
    if (typeof read === 'string') {
      staged.push(read);
      continue;
    }
    if (!canDispatch()) return undefined;
    staged.push(await uploadFile(source, read, served).catch((cause: unknown) => { throw new FileNotSent(id, cause); }));
  }
  return { staged, sent: files.map(file => ({ ...file, preview: undefined })) };
}

function cachedUpload(files: readonly AssistantFile[]): AssistantUpload | undefined {
  const staged: string[] = [];
  for (const { cached } of regularAttachments(files)) {
    if (cached === undefined) return undefined;
    staged.push(cached);
  }
  return { staged, sent: files.map(file => ({ ...file, preview: undefined })) };
}

export type SendPress = Readonly<{ revision: number | undefined; atPress: ReturnType<AssistantSendQueue['unresolved']> }>;
type SendTracking = SendPress & Readonly<{ checked: CheckedQueue; onReceived: () => void; receiptOnly?: true; canDispatch?: () => boolean }>;
type EnqueueOutcome = { readonly state: 'queued' | 'received' | 'unreceived' | 'held' } | { readonly state: 'expired'; readonly cause: Error };
export async function enqueueUpload(queue: AssistantSendQueue, value: ComposerValue, upload: AssistantUpload, tracking: SendTracking): Promise<EnqueueOutcome> {
  const spreadsheets = value.files.filter(file => file.workbook !== undefined).map(file => file.id);
  try {
    const result = await queue.enqueue(value.text, value.approvalMode, upload.staged,
      { ...tracking, spreadsheets, worksheet: value.worksheet, ...leftOutMark(value) });
    if (result === 'held') return { state: 'held' };
  } catch (error) {
    const refusal = catalogedError(error), code = refusal?.code;
    if (code === undefined) throw error;
    if (RELEASING_REFUSALS.has(code)) releaseUploads(value.files);
    if (refusal?.code === 'ASSISTANT_ATTACHMENT_UNAVAILABLE') return { state: 'expired', cause: refusal };
    if (code === 'ASSISTANT_EARLIER_MESSAGE_RECEIVED') return { state: tracking.atPress?.receivedKey === undefined ? 'queued' : 'received' };
    throw error;
  }
  if (tracking.receiptOnly === true) return { state: 'unreceived' };
  releaseUploads(value.files);
  return { state: 'queued' };
}

export async function uploadForSend(value: ComposerValue, served: Served, tracking: SendPress & { onReceived: () => void; canDispatch: () => boolean }) {
  const { queue } = served;
  const previous = tracking.atPress === undefined ? undefined : cachedUpload(value.files);
  try {
    return { upload: await uploadFiles(value.files, served, tracking.canDispatch) };
  } catch (error) {
    if (!(error instanceof FileNotSent) || queue === undefined || previous === undefined) throw error;
    const result = await enqueueUpload(queue, value, previous, { ...tracking, checked: {}, receiptOnly: true });
    if (result.state === 'queued' || result.state === 'received') return { upload: previous, reconciled: result.state };
    throw error;
  }
}

export function attachedStage(source: File): AssistantFileStage {
  return SPREADSHEET_NAME.test(source.name) ? { state: 'spreadsheet' } : { state: 'ready', source };
}

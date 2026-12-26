import type { useAssistantController } from '../assistant/assistant-controller-model.js';
import { AssistantFilesRecalled, type CheckedQueue } from '../assistant/assistant-turn-queue-model.js';
import { FILE_UNREADABLE, FileNotSent } from './assistant-file-model.js';
import type { AssistantFile, AssistantFileStage } from './assistant-panel-model.js';
import type { ComposerValue } from './composer-model.js';
import { catalogedError } from '../../../models/failures/cataloged-error.js';
import { ASSISTANT_ATTACHMENT_TYPES, ASSISTANT_FAILURES, type AssistantAttachmentMediaType } from '../../../models/dashboard/assistant.js';

type Served = ReturnType<typeof useAssistantController>;
export type AssistantSendQueue = NonNullable<Served['queue']>;
export type AssistantUpload = Readonly<{ staged: string[]; sent: readonly AssistantFile[]; gone: readonly File[] }>;

const SPREADSHEET_NAME = /\.(xlsx?|csv|tsv)$/i;
function attachmentType(name: string): { mediaType: AssistantAttachmentMediaType; maxBytes: number } | undefined {
  const extension = /\.([^.]+)$/u.exec(name)?.[1]?.toLowerCase();
  for (const [mediaType, type] of Object.entries(ASSISTANT_ATTACHMENT_TYPES) as [AssistantAttachmentMediaType, typeof ASSISTANT_ATTACHMENT_TYPES[AssistantAttachmentMediaType]][])
    if (extension !== undefined && (type.extensions as readonly string[]).includes(extension)) return { mediaType, maxBytes: type.maxBytes };
  return undefined;
}

const uploads = new WeakMap<File, string | null>();
const RELEASING_REFUSALS: ReadonlySet<string> = new Set(['ASSISTANT_ATTACHMENT_UNAVAILABLE', 'ASSISTANT_EARLIER_MESSAGE_RECEIVED']);
export const attachedSources = (files: readonly AssistantFile[]) => files.flatMap(({ stage }) => stage?.state === 'ready' ? [stage.source] : []);
export const leftOutMark = ({ gone }: AssistantUpload, { fileLeftOut }: ComposerValue) => gone.length === 0 && fileLeftOut !== true ? {} : { attachmentsLeftOut: true as const };

export function checkAttachmentType(file: File | undefined): void {
  if (file === undefined || SPREADSHEET_NAME.test(file.name)) return;
  const type = attachmentType(file.name);
  if (type === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_UNSUPPORTED);
  if (file.size > type.maxBytes) throw new Error(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_TOO_LARGE);
}

export function releaseUploads(files: readonly AssistantFile[]): void {
  for (const source of attachedSources(files)) uploads.delete(source);
}

type FileRead = { readonly state: 'read'; readonly bytes: ArrayBuffer } | { readonly state: 'gone' };
async function readBytes(source: File): Promise<FileRead> {
  try {
    return { state: 'read', bytes: await source.arrayBuffer() };
  } catch (cause) {
    if (cause instanceof DOMException && cause.name === 'NotFoundError') return { state: 'gone' };
    throw new Error(FILE_UNREADABLE, { cause });
  }
}

async function uploadFile(source: File, served: Served): Promise<string | null> {
  const held = uploads.get(source);
  if (held !== undefined) return held;
  const { name } = source;
  const type = attachmentType(name);
  if (type === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_UNSUPPORTED);
  const read = await readBytes(source);
  if (read.state === 'gone') return null;
  const result = await served.stageAttachment({ name, mediaType: type.mediaType, bytes: new Uint8Array(read.bytes) }).catch((cause: unknown) => {
    throw new Error('Could not attach the file. Try again.', { cause });
  });
  if (result.state === 'refused') throw new Error(ASSISTANT_FAILURES[result.code]);
  uploads.set(source, result.attachment.id);
  return result.attachment.id;
}

export async function uploadFiles(files: readonly AssistantFile[], served: Served): Promise<AssistantUpload> {
  const staged: string[] = [], sent: AssistantFile[] = [], gone: File[] = [];
  for (const file of files) {
    const source = file.stage?.state === 'ready' ? file.stage.source : undefined;
    const id = source === undefined ? undefined : await uploadFile(source, served).catch((cause: unknown) => { throw new FileNotSent(file.id, cause); });
    if (source !== undefined && id === null) {
      gone.push(source);
      continue;
    }
    if (typeof id === 'string') staged.push(id);
    sent.push({ ...file, preview: undefined });
  }
  return { staged, sent, gone };
}

export type SendPress = Readonly<{ revision: number | undefined; atPress: ReturnType<AssistantSendQueue['unresolved']> }>;
type SendTracking = SendPress & Readonly<{ checked: CheckedQueue; onReceived: () => void }>;
type EnqueueOutcome = { readonly state: 'queued' | 'recalled' } | { readonly state: 'expired'; readonly cause: Error };
export async function enqueueUpload(queue: AssistantSendQueue, value: ComposerValue, upload: AssistantUpload, tracking: SendTracking): Promise<EnqueueOutcome> {
  const spreadsheets = value.files.filter(file => file.workbook !== undefined).map(file => file.id);
  const filesRecalled = upload.gone.some(source => uploads.get(source) === null);
  for (const source of upload.gone) uploads.set(source, null);
  try {
    await queue.enqueue(value.text, value.approvalMode, upload.staged,
      { ...tracking, spreadsheets, worksheet: value.worksheet, ...leftOutMark(upload, value), ...(filesRecalled && { filesRecalled }) });
  } catch (error) {
    const recalled = error instanceof AssistantFilesRecalled;
    const refusal = catalogedError(error), code = refusal?.code;
    if (code === undefined && !recalled) throw error;
    for (const source of upload.gone) uploads.delete(source);
    if (recalled) return { state: 'recalled' };
    if (code !== undefined && RELEASING_REFUSALS.has(code)) releaseUploads(value.files);
    if (refusal?.code === 'ASSISTANT_ATTACHMENT_UNAVAILABLE') return { state: 'expired', cause: refusal };
    if (code === 'ASSISTANT_EARLIER_MESSAGE_RECEIVED') return { state: 'queued' };
    throw error;
  }
  releaseUploads(value.files);
  return { state: 'queued' };
}

export function attachedStage(source: File): AssistantFileStage {
  return SPREADSHEET_NAME.test(source.name) ? { state: 'spreadsheet' } : { state: 'ready', source };
}

import { assistantSetupCommand } from '../assistant/assistant-model.js';
import type { useAssistantController } from "../assistant/assistant-controller-model.js";
import { useEffect, useRef, useState } from 'react';
import { importSpreadsheetInWorker } from '../spreadsheets/spreadsheet-import-client.js';
import type { EditableWorkbook } from '../../../rules/spreadsheets/workbook-io.js';
import type { ComposerValue } from './composer-model.js';
import { ASSISTANT_ATTACHMENT_TYPES, ASSISTANT_ATTACHMENTS_PER_SEND, ASSISTANT_FAILURES, type AssistantAttachmentMediaType } from '../../../models/dashboard/assistant.js';

export type AssistantFileStage = { readonly state: 'staged' } | { readonly state: 'failed'; readonly message: string } | { readonly state: 'spreadsheet' };
export interface AssistantFile { readonly id: string; readonly name: string; readonly status: 'Attached' | 'Updated' | 'Generated'; readonly workbook?: EditableWorkbook; readonly stage?: AssistantFileStage }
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
const SETUP_TEXT_ONLY = 'Assistant setup commands accept text only. Remove attachments before sending.';

function attachmentRefusal(value: Pick<ComposerValue, 'text' | 'files'>): string | undefined {
  if (assistantSetupCommand(value.text) !== undefined && value.files.length > 0) return SETUP_TEXT_ONLY;
  if (value.files.some(file => file.stage?.state === 'failed')) return 'An attachment did not upload. Retry or remove it before sending.';
  if (value.files.filter(file => file.stage?.state === 'staged').length > ASSISTANT_ATTACHMENTS_PER_SEND) return `Attach at most ${ASSISTANT_ATTACHMENTS_PER_SEND} files to one message.`;
  return undefined;
}

function checkAttachmentType(file: File | undefined): void {
  if (file === undefined || SPREADSHEET_NAME.test(file.name)) return;
  const type = attachmentType(file.name);
  if (type === undefined) throw new Error(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_UNSUPPORTED);
  if (file.size > type.maxBytes) throw new Error(ASSISTANT_FAILURES.ASSISTANT_ATTACHMENT_TOO_LARGE);
}

async function stageAttachment(file: File, attached: AssistantFile, served: Served): Promise<AssistantFile> {
  if (SPREADSHEET_NAME.test(file.name)) return { ...attached, stage: { state: 'spreadsheet' } };
  try {
    const result = await served.stageAttachment({ name: file.name, mediaType: attachmentType(file.name)!.mediaType, bytes: new Uint8Array(await file.arrayBuffer()) });
    return result.state === 'staged' ? { ...attached, id: result.attachment.id, stage: { state: 'staged' } }
      : { ...attached, stage: { state: 'failed', message: ASSISTANT_FAILURES[result.code] } };
  } catch { return { ...attached, stage: { state: 'failed', message: 'Could not attach the file. Try again.' } }; }
}

type SendRound = Readonly<{ value: ComposerValue; conversation: AssistantConversation; served: Served; ports: AssistantPorts; isCurrent: () => boolean; onDispatched: () => void }>;

async function sendWork({ value, conversation, served, ports, isCurrent, onDispatched }: SendRound): Promise<AssistantConversation> {
  const revision = served.queue?.displayedRevision();
  const attachments = value.files.map(file => ({ id: file.id, name: file.name }));
  const next = { ...conversation, files: [...conversation.files, ...value.files] };
  for (const file of value.files) if (file.workbook) await ports.onRegisterSpreadsheet?.(file);
  if (!isCurrent()) return next;
  const staged = value.files.filter(file => file.stage?.state === 'staged').map(file => file.id);
  if (served.queue !== undefined && assistantSetupCommand(value.text) === undefined) {
    const spreadsheets = value.files.filter(file => file.workbook !== undefined).map(file => file.id);
    await served.queue.enqueue(value.text, value.approvalMode, staged, { revision, spreadsheets, worksheet: value.worksheet });
    onDispatched();
    return next;
  }
  if (served.state.turnQueue?.activeId != null || (served.state.turnQueue?.items.length ?? 0) > 0) throw new Error(ASSISTANT_FAILURES.ASSISTANT_CONVERSATION_BUSY);
  served.onAction({ type: 'edit', value: value.text });
  served.onAction({ type: 'send', approvalMode: value.approvalMode, attachments, staged, ...(value.worksheet === undefined ? {} : { worksheet: value.worksheet }) });
  onDispatched();
  return next;
}

export function useAssistantPanel({ conversationPort, ports, served }: { served: Served; conversationPort: AssistantConversationPort; ports: AssistantPorts }) {
  const [conversation, setConversation] = useState(() => conversationPort.initial());
  useEffect(() => { conversationPort.retain?.(conversation); }, [conversationPort, conversation]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const transcript = useRef<HTMLDivElement>(null);
  const [showLatest, setShowLatest] = useState(false);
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
    catch (cause) { if (identity === generation.current) setError(cause instanceof Error ? cause.message : 'The assistant action failed. Try again.'); }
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
    return attached === null || file === undefined ? attached : stageAttachment(file, attached, served);
  }
  async function send(value: ComposerValue) {
    if (refuseAttachments(value)) return false;
    const identity = generation.current, authority = currentAuthority.current;
    let dispatched = false;
    const isCurrent = () => identity === generation.current && authority === currentAuthority.current;
    await perform(() => sendWork({ value, conversation, served, ports, isCurrent, onDispatched: () => { dispatched = true; } }));
    return dispatched;
  }
  const changeQueue = (work: () => Promise<void>) => perform(async () => { await work(); return conversation; });
  function latest() { const element = transcript.current; if (element) element.scrollTop = element.scrollHeight; setShowLatest(false); }
  return { conversation, error, busy, refuseAttachments, attachFile, transcript, showLatest, latest, send, changeQueue,
    onScroll: () => { const el = transcript.current; if (el) setShowLatest(el.scrollHeight - el.clientHeight - el.scrollTop >= 48); },
    newChat: () => { generation.current += 1; setConversation({ id: crypto.randomUUID(), title: 'New chat', files: [] }); },
  };
}

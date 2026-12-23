import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { fileProblem, type FileProblem } from './assistant-file-model.js';
import type { AssistantFile } from './assistant-panel-model.js';
import type { PersonPreferences } from '../../../models/config/person-preferences.js';
import { worksheetCapture } from '../../state/worksheet-capture.js';
import { usePersonPreferences } from '../../lib/person-preferences.js';
import type { AssistantApprovalMode, AssistantModelPreferenceView, AssistantWorksheetScope } from '../../../models/dashboard/assistant.js';
import type { AssistantModelPreference } from '../../../models/config/assistant-model-preference.js';

export const ASSISTANT_MODEL = 'GPT-6.1 Sol';
export const ASSISTANT_APPROVALS = {
  ask: { label: 'Ask before every action', description: 'Confirm each proposed change.' },
  'full-access': { label: 'Full access', description: 'Start supported dry runs without asking.' },
} satisfies Record<AssistantApprovalMode, { label: string; description: string }>;
export type ComposerMenu = 'attach' | 'approval' | 'model' | 'voice';
export interface ComposerValue { readonly text: string; readonly files: readonly AssistantFile[]; readonly model: string; readonly effort: string; readonly approvalMode: AssistantApprovalMode;
  readonly worksheet?: AssistantWorksheetScope; readonly fileLeftOut?: true }
export type ComposerSend = (value: ComposerValue, onReceived?: () => void) => Promise<boolean>;
export interface ComposerDraft { readonly text: string; readonly files: readonly AssistantFile[] }
export interface ComposerDraftPort {
  read(): ComposerDraft;
  retain(draft: ComposerDraft): void;
  subscribe?(listener: (draft: ComposerDraft) => void): () => void;
}

export function composerEnterAction(shortcut: PersonPreferences['sendShortcut'], key: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'metaKey' | 'ctrlKey' | 'isComposing'>): 'send' | 'new-line' | 'native' {
  if (key.key !== 'Enter' || key.shiftKey || key.isComposing) return 'native';
  const modified = key.metaKey || key.ctrlKey;
  if (shortcut === 'enter') return modified ? 'new-line' : 'send';
  return modified ? 'send' : 'native';
}
type Submitted = readonly [version: number, text: string, files: readonly AssistantFile[], dropFailed: (() => void) | undefined];

function useComposerPopup(menu: ComposerMenu | null) {
  const popup = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!menu) return;
    function alignPopup() {
      const element = popup.current, anchor = document.getElementById(`hub-${menu}-trigger`);
      if (!element || !anchor) return;
      const left = Math.max(8, Math.min(innerWidth - element.offsetWidth - 8, anchor.getBoundingClientRect().left));
      if (element.parentElement) element.parentElement.style.left = `${left - Math.round(left * devicePixelRatio) / devicePixelRatio}px`;
    }
    const frame = requestAnimationFrame(alignPopup);
    window.addEventListener('resize', alignPopup);
    return () => { cancelAnimationFrame(frame); window.removeEventListener('resize', alignPopup); };
  }, [menu]);
  return popup;
}

function useTextareaHeight(text: string) {
  const textarea = useRef<HTMLTextAreaElement>(null);
  useLayoutEffect(() => {
    const field = textarea.current;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = `${Math.min(120, Math.max(54, field.scrollHeight))}px`;
  }, [text]);
  return textarea;
}

function useSettlement(settlementKey: string | undefined, { text, files }: ComposerDraft, draftVersion: RefObject<number>, clear: () => void) {
  const submitted = useRef<Submitted | undefined>(undefined);
  const settled = useRef(settlementKey);
  useLayoutEffect(() => {
    if (settled.current === settlementKey) return;
    settled.current = settlementKey;
    const sent = submitted.current; submitted.current = undefined;
    if (sent?.[0] === draftVersion.current && sent[1] === text && sent[2] === files) {
      clear();
      sent[3]?.();
    }
  }, [settlementKey, text, files, draftVersion, clear]);
  return submitted;
}

function useDraftMount(draft: ComposerDraftPort | undefined, setText: (text: string) => void, setFiles: (files: readonly AssistantFile[]) => void) {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    const unsubscribe = draft?.subscribe?.(next => {
      setText(next.text);
      setFiles(next.files);
    });
    return () => {
      mounted.current = false;
      unsubscribe?.();
    };
  }, [draft, setText, setFiles]);
  return mounted;
}

export function useFullAccessAllowed(): boolean {
  const { value, state } = usePersonPreferences();
  return value.assistantFullAccess && (state === 'ready' || state === 'saving');
}

type ComposerInput = {
  settlementKey?: string; awaitsReply?: (text: string) => boolean; onSend: ComposerSend;
  initialText?: string; initialApproval?: AssistantApprovalMode; draft?: ComposerDraftPort; fullAccessAllowed?: boolean;
};

export function useComposer({ onSend, draft, initialText = '', initialApproval = 'ask', settlementKey, awaitsReply = () => true, fullAccessAllowed = false }: ComposerInput) {
  const [text, setText] = useState(() => draft?.read().text ?? initialText);
  const [files, setFiles] = useState<readonly AssistantFile[]>(() => draft?.read().files ?? []);
  const mounted = useDraftMount(draft, setText, setFiles);
  const draftVersion = useRef(0);
  useLayoutEffect(() => {
    draftVersion.current++;
    draft?.retain({ text, files });
  }, [draft, text, files]);
  const effort = 'Medium';
  const [pickedApproval, setApprovalMode] = useState(initialApproval);
  if (!fullAccessAllowed && pickedApproval !== 'ask') setApprovalMode('ask');
  const approvalMode = fullAccessAllowed ? pickedApproval : 'ask';
  const [menu, setMenu] = useState<ComposerMenu | null>(null);
  const textarea = useTextareaHeight(text);
  const fileInput = useRef<HTMLInputElement>(null);
  const popup = useComposerPopup(menu);
  const sending = useRef(false);
  const clear = useCallback(() => { setText(''); setFiles([]); setMenu(null); }, []);
  const submitted = useSettlement(settlementKey, { text, files }, draftVersion, clear);
  async function send(dropFailed?: () => void) {
    if (!text.trim() || sending.current) return;
    sending.current = true;
    const version = draftVersion.current;
    const retained = draft?.read(), worksheet = worksheetCapture.read()?.scope;
    submitted.current = awaitsReply(text) ? [version, text, files, dropFailed] : undefined;
    const emptyClosedDraft = () => { if (!mounted.current && draft !== undefined && draft.read() === retained) draft.retain({ text: '', files: [] }); };
    const received = () => {
      emptyClosedDraft();
      if (version !== draftVersion.current) return;
      clear();
      dropFailed?.();
    };
    try {
      if (await onSend({ text, files, model: ASSISTANT_MODEL, effort, approvalMode,
        ...(worksheet === undefined ? {} : { worksheet }), ...(dropFailed && { fileLeftOut: true as const }) }, received)) {
        submitted.current = undefined;
        emptyClosedDraft();
        dropFailed?.();
        if (version === draftVersion.current) { setText(''); setMenu(null); }
        if (files.length) setFiles(current => current.filter(file => !files.some(sent => sent.id === file.id)));
      }
    } finally { sending.current = false; }
  }
  return { text, setText, files, setFiles, effort, approvalMode, setApprovalMode, menu, setMenu, textarea, fileInput, popup, send };
}

export function usePickedModel(modelPreference: AssistantModelPreferenceView['preference'] | undefined) {
  const [picked, setPicked] = useState<AssistantModelPreference>();
  const [pickedFor, setPickedFor] = useState(modelPreference);
  if (pickedFor !== modelPreference) {
    setPickedFor(modelPreference);
    setPicked(undefined);
  }
  return [picked, setPicked] as const;
}

type Composer = ReturnType<typeof useComposer>;

type PendingFile = Readonly<{ id: string; source: File; problem?: FileProblem }>;

export function useAttachments(composer: Composer, load: (file: File) => Promise<AssistantFile | null>) {
  const [pending, setPending] = useState<readonly PendingFile[]>([]);
  const show = (entry: PendingFile) => setPending(files => files.some(file => file.id === entry.id) ? files.map(file => file.id === entry.id ? entry : file) : [...files, entry]);
  const drop = (id: string) => setPending(files => files.filter(file => file.id !== id));
  async function attach(source: File, id: string = crypto.randomUUID()) {
    show({ id, source });
    try {
      const file = await load(source);
      if (file) composer.setFiles(files => [...files.filter(existing => existing.id !== file.id), file]);
      drop(id);
    }
    catch (cause) { show({ id, source, problem: fileProblem(cause) }); }
    finally { composer.textarea.current?.focus(); }
  }
  const failed = pending.filter(file => file.problem !== undefined);
  return { pending, attaching: failed.length < pending.length, attach, drop,
    dropFailed: failed.length === 0 ? undefined : () => setPending(files => files.filter(file => !failed.includes(file))) };
}

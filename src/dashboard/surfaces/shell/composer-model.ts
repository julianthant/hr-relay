import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { fileProblem, type FileProblem } from './assistant-file-model.js';
import type { AssistantFile } from './assistant-panel-model.js';
import type { PersonPreferences } from '../../../models/config/person-preferences.js';
import { worksheetIdentity } from '../assistant/assistant-turn-queue-model.js';
import { worksheetCapture } from '../../state/worksheet-capture.js';
import { usePersonPreferences } from '../../lib/person-preferences.js';
import type { AssistantApprovalMode, AssistantModelPreferenceView, AssistantWorksheetScope } from '../../../models/dashboard/assistant.js';
import type { AssistantModelPreference } from '../../../models/config/assistant-model-preference.js';
const ASSISTANT_MODEL = 'GPT-6.1 Sol';
const worksheetKey = (scope?: AssistantWorksheetScope) => JSON.stringify(worksheetIdentity(scope));
export const ASSISTANT_APPROVALS = {
  ask: { label: 'Ask before every action', description: 'Confirm each proposed change.' },
  'full-access': { label: 'Full access', description: 'Start supported dry runs without asking.' },
} satisfies Record<AssistantApprovalMode, { label: string; description: string }>;
export type ComposerMenu = 'attach' | 'approval' | 'model';
export interface ComposerValue { readonly text: string; readonly files: readonly AssistantFile[]; readonly model: string; readonly effort: string; readonly approvalMode: AssistantApprovalMode;
  readonly worksheet?: AssistantWorksheetScope; readonly fileLeftOut?: true }
export type ComposerResult = 'stopped' | 'settled' | 'waiting';
export type ComposerReceipt = (() => void) & { hold?: () => void; blocked?: () => boolean };
export type ComposerSend = (value: ComposerValue, onReceived?: ComposerReceipt) => Promise<ComposerResult>;
interface ComposerDraft { readonly text: string; readonly files: readonly AssistantFile[]; readonly pending?: readonly PendingFile[] }
type DropFailed = (pending: readonly PendingFile[]) => readonly PendingFile[];
export type ComposerDraftPort = ReturnType<typeof createSessionDraft>;

export function composerEnterAction(shortcut: PersonPreferences['sendShortcut'], key: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'metaKey' | 'ctrlKey' | 'isComposing'>): 'send' | 'new-line' | 'native' {
  if (key.key !== 'Enter' || key.shiftKey || key.isComposing) return 'native';
  const modified = key.metaKey || key.ctrlKey;
  if (shortcut === 'enter') return modified ? 'new-line' : 'send';
  return modified ? 'send' : 'native';
}

function afterReceipt(draft: ComposerDraft, files: readonly AssistantFile[], clear: boolean, dropFailed?: DropFailed): ComposerDraft {
  const pending = dropFailed ? dropFailed(draft.pending ?? []) : draft.pending;
  return {
    text: clear ? '' : draft.text,
    files,
    ...(pending?.length && { pending }),
  };
}

function promptReceipt(blocked: () => boolean, hold: () => void, settle: () => void): ComposerReceipt {
  let done = false;
  function receive() {
    if (done) return;
    done = true;
    settle();
  }
  receive.blocked = blocked;
  receive.hold = () => { if (!done) hold(); };
  return receive;
}

export function createSessionDraft(text: string, save?: (text: string, settled: boolean) => void, files: readonly AssistantFile[] = []) {
  let draft: ComposerDraft = { text, files };
  let prompt: { held: boolean; accepted?: { key: string | undefined; files: ReadonlySet<string> } } = { held: false };
  let sending = false;
  const listeners = new Set<() => void>();
  function retain(next: ComposerDraft, settled = false, release = false) {
    const changed = draft.text !== next.text;
    if (!changed && !release && draft.pending === next.pending && draft.files.length === next.files.length
      && draft.files.every((file, i) => file.id === next.files[i]?.id && file.missing === next.files[i]?.missing)) return;
    draft = next;
    if (changed || release) prompt = { held: false };
    if (changed) save?.(next.text, settled);
    for (const listener of listeners) listener();
  }
  return {
    read: () => draft,
    blocked: () => prompt.held,
    retain: (next: ComposerDraft, settled = false) => retain(next, settled),
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async runSend(send: () => Promise<ComposerResult>): Promise<ComposerResult> {
      if (sending) return 'stopped';
      sending = true;
      try { return await send(); }
      finally { sending = false; }
    },
    receipt(worksheet: AssistantWorksheetScope | undefined, dropFailed?: DropFailed) {
      const sent = draft.files, submitted = prompt, previous = submitted.accepted, key = worksheetKey(worksheet);
      const blocked = () => submitted.held || (submitted.accepted !== previous && submitted.accepted?.key === key
        && sent.every(file => submitted.accepted?.files.has(file.id)));
      return promptReceipt(blocked, () => {
        if (submitted !== prompt || submitted.held) return;
        submitted.held = true;
        draft = { ...draft };
        for (const listener of listeners) listener();
      }, () => {
        const release = submitted === prompt && submitted.held;
        const accepted = new Set(sent.map(file => file.id));
        submitted.accepted = { key, files: accepted };
        const remaining = draft.files.filter(file => !accepted.has(file.id));
        const clear = submitted === prompt && remaining.length === 0 && worksheetKey(worksheetCapture.read()?.scope) === key;
        retain(afterReceipt(draft, remaining, clear, dropFailed), true, release);
      });
    },
  };
}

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

export function useFullAccessAllowed(): boolean {
  const { value, state } = usePersonPreferences();
  return value.assistantFullAccess && (state === 'ready' || state === 'saving');
}

type ComposerInput = {
  onSend: ComposerSend;
  initialText?: string; initialApproval?: AssistantApprovalMode; draft?: ComposerDraftPort; fullAccessAllowed?: boolean;
};

export function useComposer({ onSend, draft, initialText = '', initialApproval = 'ask', fullAccessAllowed = false }: ComposerInput) {
  const [local] = useState(() => draft ?? createSessionDraft(initialText));
  const store = draft ?? local;
  const snapshot = useSyncExternalStore(store.subscribe, store.read, store.read);
  const { text, files, pending = [] } = snapshot;
  const setText = (next: string) => store.retain({ ...store.read(), text: next });
  const setFiles = (next: readonly AssistantFile[] | ((files: readonly AssistantFile[]) => readonly AssistantFile[])) => {
    const current = store.read();
    store.retain({ ...current, files: typeof next === 'function' ? next(current.files) : next });
  };
  const setPending = (update: (files: readonly PendingFile[]) => readonly PendingFile[]) => store.retain({ ...store.read(), pending: update(store.read().pending ?? []) });
  const [pickedApproval, setApprovalMode] = useState(initialApproval);
  if (!fullAccessAllowed && pickedApproval !== 'ask') setApprovalMode('ask');
  const approvalMode = fullAccessAllowed ? pickedApproval : 'ask';
  const [menu, setMenu] = useState<ComposerMenu | null>(null);
  const textarea = useTextareaHeight(text);
  const fileInput = useRef<HTMLInputElement>(null);
  const popup = useComposerPopup(menu);
  async function send(dropFailed?: DropFailed) {
    if (snapshot !== store.read() || !text.trim() || store.blocked()) return;
    const worksheet = worksheetCapture.read()?.scope, received = store.receipt(worksheet, dropFailed);
    const result = await store.runSend(() => {
      setMenu(null);
      return onSend({ text, files, model: ASSISTANT_MODEL, effort: 'Medium', approvalMode,
        ...(worksheet === undefined ? {} : { worksheet }), ...(dropFailed && { fileLeftOut: true as const }) }, received);
    });
    if (result === 'settled') received();
  }
  return { text, setText, files, setFiles, blocked: store.blocked(), pending, setPending, approvalMode, setApprovalMode, menu, setMenu, textarea, fileInput, popup, send };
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

type PendingFile = Readonly<{ id: string; source: File; problem?: FileProblem }>;

export function useAttachments(composer: ReturnType<typeof useComposer>, load: (file: File) => Promise<AssistantFile | null>) {
  const { pending, setPending } = composer;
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
    dropFailed: failed.length === 0 ? undefined : (files: readonly PendingFile[]) => files.filter(file => !failed.includes(file)) };
}

import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { fileProblem, type FileProblem } from './assistant-file-model.js';
import type { AssistantFile } from './assistant-panel-model.js';
import type { PersonPreferences } from '../../../models/config/person-preferences.js';
import { worksheetCapture } from '../../state/worksheet-capture.js';
import { usePersonPreferences } from '../../lib/person-preferences.js';
import type { AssistantApprovalMode, AssistantModelPreferenceView, AssistantWorksheetScope } from '../../../models/dashboard/assistant.js';
import type { AssistantModelPreference } from '../../../models/config/assistant-model-preference.js';

const ASSISTANT_MODEL = 'GPT-6.1 Sol';
export const ASSISTANT_APPROVALS = {
  ask: { label: 'Ask before every action', description: 'Confirm each proposed change.' },
  'full-access': { label: 'Full access', description: 'Start supported dry runs without asking.' },
} satisfies Record<AssistantApprovalMode, { label: string; description: string }>;
export type ComposerMenu = 'attach' | 'approval' | 'model';
export interface ComposerValue { readonly text: string; readonly files: readonly AssistantFile[]; readonly model: string; readonly effort: string; readonly approvalMode: AssistantApprovalMode;
  readonly worksheet?: AssistantWorksheetScope; readonly fileLeftOut?: true }
export type ComposerSend = (value: ComposerValue, onReceived?: () => void) => Promise<boolean>;
interface ComposerDraft { readonly text: string; readonly files: readonly AssistantFile[]; readonly pending?: readonly PendingFile[] }
type DropFailed = (pending: readonly PendingFile[]) => readonly PendingFile[];
export type ComposerDraftPort = ReturnType<typeof createSessionDraft>;

export function composerEnterAction(shortcut: PersonPreferences['sendShortcut'], key: Pick<KeyboardEvent, 'key' | 'shiftKey' | 'metaKey' | 'ctrlKey' | 'isComposing'>): 'send' | 'new-line' | 'native' {
  if (key.key !== 'Enter' || key.shiftKey || key.isComposing) return 'native';
  const modified = key.metaKey || key.ctrlKey;
  if (shortcut === 'enter') return modified ? 'new-line' : 'send';
  return modified ? 'send' : 'native';
}

export function createSessionDraft(text: string, save?: (text: string, settled: boolean) => void, files: readonly AssistantFile[] = []) {
  let draft: ComposerDraft = { text, files };
  let revision = 0;
  let reply: { key: string | undefined; receive: () => void } | undefined;
  const listeners = new Set<() => void>();
  function retain(next: ComposerDraft, settled = false) {
    const changed = draft.text !== next.text;
    if (changed || draft.files.length !== next.files.length || draft.files.some((file, i) => file.id !== next.files[i]?.id)) {
      if (!settled) revision++;
    } else if (draft.pending === next.pending && draft.files.every((file, i) => file.missing === next.files[i]?.missing)) return;
    draft = next;
    if (changed) save?.(next.text, settled);
    for (const listener of listeners) listener();
  }
  return {
    read: () => draft,
    retain,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    submit(wait: boolean, key: string | undefined, dropFailed?: DropFailed) {
      const version = revision, sent = draft.files;
      let done = false;
      function receive() {
        if (done) return;
        done = true;
        if (reply?.receive === receive) reply = undefined;
        const pending = dropFailed ? dropFailed(draft.pending ?? []) : draft.pending;
        retain({
          text: revision === version ? '' : draft.text,
          files: draft.files.filter(file => !sent.some(original => original.id === file.id)),
          ...(pending?.length && { pending }),
        }, true);
      }
      reply = wait ? { key, receive } : undefined;
      return receive;
    },
    settle(key: string | undefined) {
      if (reply && key !== undefined && reply.key !== key) reply.receive();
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
  settlementKey?: string; awaitsReply?: (text: string) => boolean; onSend: ComposerSend;
  initialText?: string; initialApproval?: AssistantApprovalMode; draft?: ComposerDraftPort; fullAccessAllowed?: boolean;
};

export function useComposer({ onSend, draft, initialText = '', initialApproval = 'ask', settlementKey, awaitsReply = () => true, fullAccessAllowed = false }: ComposerInput) {
  const [local] = useState(() => draft ?? createSessionDraft(initialText));
  const store = draft ?? local;
  const { text, files, pending = [] } = useSyncExternalStore(store.subscribe, store.read, store.read);
  useLayoutEffect(() => store.settle(settlementKey), [store, settlementKey]);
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
  const sending = useRef(false);
  async function send(dropFailed?: DropFailed) {
    if (!text.trim() || sending.current) return;
    sending.current = true;
    const worksheet = worksheetCapture.read()?.scope;
    const received = store.submit(awaitsReply(text), settlementKey, dropFailed);
    setMenu(null);
    try {
      if (await onSend({ text, files, model: ASSISTANT_MODEL, effort: 'Medium', approvalMode,
        ...(worksheet === undefined ? {} : { worksheet }), ...(dropFailed && { fileLeftOut: true as const }) }, received)) received();
    } finally { sending.current = false; }
  }
  return { text, setText, files, setFiles, pending, setPending, approvalMode, setApprovalMode, menu, setMenu, textarea, fileInput, popup, send };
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

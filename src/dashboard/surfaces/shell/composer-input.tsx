import { useId, useRef, useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { ArrowUp, ChevronDown, Hand, Mic, Table, Plus, ShieldAlert, Square, X } from 'lucide-react';
import { Skeleton, InputGroup, InputGroupTextarea, InputGroupAddon, InputGroupButton, DropdownMenu, DropdownMenuTrigger,
  DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuItem, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, Tooltip } from '../../ds/ui.js';
import {
  ASSISTANT_APPROVALS, ASSISTANT_MODEL, composerEnterAction, useAttachments, useComposer, useFullAccessAllowed, usePickedModel,
  type ComposerMenu, type ComposerSend, type ComposerDraftPort,
} from './composer-model.js';
import { readAssistantAttachment, type AssistantPorts, type UnsentFile } from './assistant-panel-model.js';
import { useAssistantModelChoice } from './assistant-approval-model.js';
import { FileTile } from './assistant-thread.js';
import type { QueueEdit } from './assistant-queue-edit-model.js';
import './composer-input.css';
import { worksheetCapture } from '../../state/worksheet-capture.js';
import { usePersonPreferences } from '../../lib/person-preferences.js';
import { AssistantApprovalModeSchema, type AssistantApprovalMode, type AssistantModelPreferenceView } from '../../../models/dashboard/assistant.js';
import { ASSISTANT_EFFORT_LABELS, AssistantModelPreferenceSchema, assistantModelLabel, type AssistantModelPreference } from '../../../models/config/assistant-model-preference.js';

const optionCopy = (label: string, description?: string) => <span className="hub-option-copy">{description === undefined ? label : <><span>{label}</span><small>{description}</small></>}</span>;
const menuTitle = (title: string) => <DropdownMenuLabel className="hub-menu-title">{title}</DropdownMenuLabel>;
const menuRadio = (value: string, copy: ReactNode, saving = false) => <DropdownMenuRadioItem closeOnClick disabled={saving} className="hub-menu-option" key={value} value={value}>{copy}</DropdownMenuRadioItem>;

function handleEnter(event: KeyboardEvent<HTMLTextAreaElement>, sendShortcut: Parameters<typeof composerEnterAction>[0], send: () => void, setText: (next: string) => void): void {
  const action = composerEnterAction(sendShortcut, event.nativeEvent);
  if (action === 'native') return;
  event.preventDefault();
  if (action === 'send') { send(); return; }
  const field = event.currentTarget, start = field.selectionStart, next = `${field.value.slice(0, start)}\n${field.value.slice(field.selectionEnd)}`;
  flushSync(() => setText(next));
  field.setSelectionRange(start + 1, start + 1);
}

export function CapturedRows({ preview }: { preview: boolean }) {
  const capture = useSyncExternalStore(worksheetCapture.subscribe, worksheetCapture.read, worksheetCapture.read);
  if (preview || capture === undefined) return null;
  const { label, refusal } = capture;
  return <div className="hub-rows" data-worksheet-scope=""><Table aria-hidden /><Tooltip content={label} whenCut><span>{label}</span></Tooltip>
    {refusal !== undefined && <Tooltip content={refusal} whenCut variant="wrap"><small role="status">{refusal}</small></Tooltip>}
    <button className="hub-icon" type="button" aria-label={`Remove ${label}`} onClick={worksheetCapture.dismiss}><X aria-hidden /></button></div>;
}

type ComposerDraftControls = { port?: ComposerDraftPort; initialText?: string; initialApproval?: AssistantApprovalMode; onEdit?: (value: string) => void };
type ComposerModelControls = { loading?: boolean; preference?: AssistantModelPreferenceView['preference']; accountNoticeShown?: boolean };
type ComposerSubmitControls = { onStop?: () => void; sending?: boolean; sendDisabled?: boolean; settlementKey?: string; awaitsReply?: (text: string) => boolean; unsentFile?: UnsentFile | undefined };
const NO_DRAFT: ComposerDraftControls = {};
const NO_MODEL: ComposerModelControls = {};
const NO_SUBMISSION: ComposerSubmitControls = {};
const sendHeld = ({ sending, sendDisabled }: ComposerSubmitControls) => sending === true || sendDisabled === true;

type ComposerInputProps = Pick<AssistantPorts, 'onAttachFile'> & {
  onSend: ComposerSend; disabled?: boolean; autoFocus?: boolean; preview?: boolean;
  draft?: ComposerDraftControls; model?: ComposerModelControls; submission?: ComposerSubmitControls;
  children?: (approvalMode: AssistantApprovalMode) => ReactNode;
};

type QueuedEditorProps = {
  edit: QueueEdit; disabled: boolean; children: ReactNode;
  onEdit: (text: string) => void; onSend: ComposerSend; onCancel: () => void;
};
const settlesAtOnce = () => false;
const leftQueue = (files: readonly string[]) => files.length === 0
  ? 'Original already left the queue.'
  : `Original already left the queue. ${files.join(', ')} ${files.length === 1 ? 'is' : 'are'} not attached.`;

export function QueuedMessageEditor({ edit: { item, queued }, disabled, onEdit, onSend, onCancel, children }: QueuedEditorProps) {
  const { sendShortcut } = usePersonPreferences().value;
  const composer = useComposer({ onSend, initialText: item.message, awaitsReply: settlesAtOnce });
  const { text, textarea } = composer, id = useId(), empty = !text.trim();
  const send = () => { if (!disabled && !empty) void composer.send(); };
  const setText = (next: string) => {
    composer.setText(next);
    onEdit(next);
  };
  return <div className="hub-composer-wrap" onKeyDown={event => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    onCancel();
  }}>
    {children}
    <InputGroup aria-label={queued ? 'Edit queued message' : 'New message'} onSubmit={event => {
      event.preventDefault();
      send();
    }}>
      <div role="status" className="hub-queue-left">{!queued && leftQueue(item.attachments.map(({ name }) => name))}</div>
      {queued && item.attachments.length > 0 && <ul className="hub-files" aria-label="Attached files">{item.attachments.map(file => <FileTile key={file.id} name={file.name} />)}</ul>}
      <label className="hub-sr-only" htmlFor={id}>{queued ? 'Queued message' : 'Message Relay'}</label>
      <InputGroupTextarea id={id} name="message" autoFocus ref={textarea} autoComplete="off" rows={1} maxLength={4000} value={text}
        onChange={event => setText(event.target.value)} onKeyDown={event => handleEnter(event, sendShortcut, send, setText)} />
      <InputGroupAddon aria-label="Message controls">
        <InputGroupButton type="button" size="sm" className="ml-auto" onClick={onCancel}>Cancel</InputGroupButton>
        <InputGroupButton type="submit" id="hub-send" aria-label={queued ? 'Save message' : 'Send message'} disabled={disabled} aria-disabled={empty || undefined}><ArrowUp aria-hidden /></InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  </div>;
}

type Attachments = Pick<ReturnType<typeof useAttachments>, 'pending' | 'attach' | 'drop'>;

function AttachedFiles({ composer: { files, setFiles }, attachments: { pending, attach, drop }, submission: { sending, unsentFile } }: {
  composer: ReturnType<typeof useComposer>; attachments: Attachments; submission: ComposerSubmitControls;
}) {
  if (files.length + pending.length === 0) return null;
  return <ul className="hub-files" aria-label="Attached files">
    {files.map(({ id, name, preview, stage }) => <FileTile key={id} name={name} preview={preview} disabled={sending} problem={unsentFile?.id === id ? unsentFile.words : undefined}
      note={stage?.state === 'spreadsheet' ? 'Added to Spreadsheets only' : undefined} onRemove={() => setFiles(current => current.filter(file => file.id !== id))} />)}
    {pending.map(({ id, source, problem }) => <FileTile key={id} name={source.name} reading={problem === undefined} problem={problem?.words}
      onRetry={problem?.retry ? () => { void attach(source, id); } : undefined} onRemove={problem && (() => drop(id))} />)}
  </ul>;
}

function SendButton({ stop, empty, disabled, onStop }: { stop: boolean; empty: boolean; disabled: boolean | undefined; onStop: (() => void) | undefined }) {
  return <InputGroupButton type={stop ? "button" : "submit"} id="hub-send" data-stop-reply={stop || undefined} aria-label={stop ? "Stop reply" : "Send message"}
    disabled={disabled} aria-disabled={!stop && empty || undefined} onClick={stop ? onStop : undefined}>
    {stop ? <Square aria-hidden fill="currentColor" /> : <ArrowUp aria-hidden />}
  </InputGroupButton>;
}

export function ComposerInput({ onSend, onAttachFile, disabled, autoFocus, preview = true, children,
  draft: { port, initialText = '', initialApproval, onEdit } = NO_DRAFT, model: { loading: modelLoading, preference: modelPreference, accountNoticeShown } = NO_MODEL,
  submission = NO_SUBMISSION }: ComposerInputProps) {
  const { onStop, sendDisabled, settlementKey, awaitsReply } = submission;
  const { sendShortcut } = usePersonPreferences().value;
  const fullAccessAllowed = useFullAccessAllowed();
  const composer = useComposer({ onSend, initialText, initialApproval, draft: port, settlementKey, awaitsReply, fullAccessAllowed });
  const { text, effort, textarea, fileInput, approvalMode } = composer;
  const id = useId();
  const choice = useAssistantModelChoice();
  const [picked, setPicked] = usePickedModel(modelPreference);
  const focusOnClose = useRef(false);
  const attachments = useAttachments(composer, onAttachFile ?? readAssistantAttachment), { attaching, attach, dropFailed } = attachments;
  const empty = !text.trim(), stop = onStop !== undefined && empty;
  const blocked = disabled || sendHeld(submission) || attaching || picked !== undefined;
  const send = () => {
    if (blocked || empty) return;
    void composer.send(dropFailed);
  };
  const setText = (next: string) => { composer.setText(next); onEdit?.(next); };
  const menu = (kind: ComposerMenu, label: string, trigger: ReactNode, children: ReactNode) => <DropdownMenu open={composer.menu === kind} onOpenChange={open => {
    if (open) focusOnClose.current = false;
    composer.setMenu(open ? kind : null);
  }}>
    <Tooltip content={kind === 'model' ? undefined : label} {...(kind === 'approval' && approvalMode === 'full-access' ? { open: false } : {})}><DropdownMenuTrigger asChild><InputGroupButton id={`hub-${kind}-trigger`}
      size={kind === 'model' || kind === 'approval' && approvalMode === 'full-access' ? 'sm' : 'icon-sm'} aria-label={label}
      className={kind === 'approval' && approvalMode === 'full-access' ? 'hub-full-access' : undefined}
      disabled={disabled || attaching || !preview && kind === 'approval' && modelPreference === undefined}>{trigger}</InputGroupButton></DropdownMenuTrigger></Tooltip>
    <DropdownMenuContent ref={composer.popup} finalFocus={() => kind === 'voice' && focusOnClose.current ? textarea.current : true} side="top" align="start"
      sideOffset={8} collisionAvoidance={{ side: 'none', align: 'shift' }} collisionPadding={8} className="hub-assistant-menu hub-menu" data-menu={kind}>
      <DropdownMenuGroup>{children}</DropdownMenuGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
  const modelMenu = () => {
    if (modelLoading) return <span className="hub-model-text"><Skeleton className="h-3.5 w-28" /></span>;
    const shown = picked ?? modelPreference, saving = picked !== undefined;
    if (shown === undefined && accountNoticeShown) return <span className="hub-model-text" />;
    const model = preview ? ASSISTANT_MODEL : shown === undefined ? 'Model unavailable' : assistantModelLabel(shown.slug);
    const shownEffort = preview ? effort : shown && ASSISTANT_EFFORT_LABELS[shown.effort];
    const label = shownEffort === undefined ? model : `${model} · ${shownEffort}`;
    if (preview || shown === undefined || choice === undefined) return <Tooltip content={label} whenCut><span id="hub-model-text" className="hub-model-text">{label}</span></Tooltip>;
    const pick = (next: AssistantModelPreference) => {
      setPicked(next);
      void choice.choose(next).finally(() => setPicked(undefined));
    };
    return menu('model', `Model: ${model}, ${shownEffort} effort`, <><span>{model}</span><span className="hub-effort">{shownEffort}</span><ChevronDown aria-hidden /></>, <>
      {menuTitle('Select model')}
      <DropdownMenuRadioGroup value={shown.slug} onValueChange={slug => { if (slug !== shown.slug) pick({ slug, effort: shown.effort }); }}>
        {choice.models.map(({ slug }) => menuRadio(slug, optionCopy(assistantModelLabel(slug)), saving))}
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator className="hub-menu-separator" />
      {menuTitle('Thinking effort')}
      <DropdownMenuRadioGroup value={shown.effort} onValueChange={value => {
        const next = AssistantModelPreferenceSchema.shape.effort.parse(value);
        if (next !== shown.effort) pick({ slug: shown.slug, effort: next });
      }}>
        {Object.entries(ASSISTANT_EFFORT_LABELS).map(([value, name]) => menuRadio(value, optionCopy(name), saving))}
      </DropdownMenuRadioGroup>
    </>);
  };
  const approvalMenu = () => {
    const { label } = ASSISTANT_APPROVALS[approvalMode];
    return menu('approval', label, <>{approvalMode === 'full-access' ? <><ShieldAlert aria-hidden /><span>{label}</span></> : <Hand aria-hidden />}</>, <>
      {menuTitle('How should Relay actions be approved?')}
      <DropdownMenuRadioGroup value={approvalMode} onValueChange={value => composer.setApprovalMode(AssistantApprovalModeSchema.parse(value))}>
        {(fullAccessAllowed ? AssistantApprovalModeSchema.options : ['ask'] as const).map(mode => menuRadio(mode, optionCopy(ASSISTANT_APPROVALS[mode].label, ASSISTANT_APPROVALS[mode].description)))}
      </DropdownMenuRadioGroup>
    </>);
  };
  const attachMenu = () => menu('attach', 'Add files', <Plus aria-hidden />, <>
    {preview && menuTitle('Add to this chat')}
    <DropdownMenuItem className="hub-menu-option" onSelect={() => fileInput.current?.click()}><Plus aria-hidden />{optionCopy('Attach file')}</DropdownMenuItem>
  </>);
  const voiceMenu = () => menu('voice', 'Voice input', <Mic aria-hidden />, <>
    {menuTitle('Voice input')}<p className="hub-caption hub-voice-note">Voice recording is simulated in this UI mock.</p>
    <DropdownMenuItem className="hub-menu-option" onSelect={() => {
      focusOnClose.current = true;
      composer.setText('Check the current employment details for Alex Rivera.');
    }}><Mic aria-hidden />{optionCopy('Use sample transcript', 'Add a sample request to the composer')}</DropdownMenuItem>
  </>);
  return <div className="hub-composer-wrap">
    {children?.(approvalMode)}
    <InputGroup aria-label="Message composer" onSubmit={event => { event.preventDefault(); send(); }}>
      <CapturedRows preview={preview} /><AttachedFiles composer={composer} attachments={attachments} submission={submission} />
      <label className="hub-sr-only" htmlFor={id}>Message Relay</label>
      <InputGroupTextarea id={id} name="message" autoFocus={autoFocus} ref={textarea} autoComplete="off" rows={1} maxLength={4000} placeholder="Ask Relay" value={text} disabled={disabled}
        onChange={event => setText(event.target.value)} onKeyDown={event => handleEnter(event, sendShortcut, send, setText)} />
      <InputGroupAddon aria-label="Message controls">{attachMenu()}{approvalMenu()}{modelMenu()}{preview && voiceMenu()}
        <SendButton stop={stop} empty={empty} disabled={stop ? sendDisabled : blocked} onStop={onStop} /></InputGroupAddon>
    </InputGroup>
    <input type="file" hidden ref={fileInput} onChange={event => {
      const file = event.target.files?.[0]; event.target.value = '';
      if (file) void attach(file);
    }} />
  </div>;
}

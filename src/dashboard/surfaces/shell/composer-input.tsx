import { useSyncExternalStore, type KeyboardEvent, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { ArrowUp, ChevronDown, Hand, Table, Plus, ShieldAlert, Square, X } from 'lucide-react';
import { Skeleton, InputGroup, InputGroupTextarea, InputGroupAddon, InputGroupButton, DropdownMenu, DropdownMenuTrigger,
  DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuItem, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator, Tooltip } from '../../ds/ui.js';
import {
  ASSISTANT_APPROVALS, composerEnterAction, useAttachments, useComposer, useFullAccessAllowed, usePickedModel,
  type ComposerMenu, type ComposerSend, type ComposerDraftPort,
} from './composer-model.js';
import { readAssistantAttachment, type AssistantPorts, type UnsentFile } from './assistant-panel-model.js';
import { useAssistantModelChoice } from './assistant-approval-model.js';
import { FILE_MISSING } from './assistant-file-model.js';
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
  if (action === 'send') {
    if (!event.repeat) send();
    return;
  }
  const field = event.currentTarget, start = field.selectionStart, next = `${field.value.slice(0, start)}\n${field.value.slice(field.selectionEnd)}`;
  flushSync(() => setText(next));
  field.setSelectionRange(start + 1, start + 1);
}

export function CapturedRows() {
  const capture = useSyncExternalStore(worksheetCapture.subscribe, worksheetCapture.read, worksheetCapture.read);
  if (capture === undefined) return null;
  const { label, refusal } = capture;
  return <div className="hub-rows" data-worksheet-scope=""><Table aria-hidden /><Tooltip content={label} whenCut><span>{label}</span></Tooltip>
    {refusal !== undefined && <Tooltip content={refusal} whenCut variant="wrap"><small role="status">{refusal}</small></Tooltip>}
    <Tooltip content="Remove"><button className="hub-icon" type="button" aria-label={`Remove ${label}`} onClick={worksheetCapture.dismiss}><X aria-hidden /></button></Tooltip></div>;
}

type ComposerDraftControls = { port?: ComposerDraftPort; initialText?: string; initialApproval?: AssistantApprovalMode; onEdit?: (value: string) => void };
type ComposerModelControls = { loading?: boolean; preference?: AssistantModelPreferenceView['preference']; accountNoticeShown?: boolean };
type ComposerSubmitControls = { onStop?: () => void; sending?: boolean; sendDisabled?: boolean; settlementKey?: string; awaitsReply?: (text: string) => boolean; unsentFile?: UnsentFile | undefined };
const NO_DRAFT: ComposerDraftControls = {};
const NO_MODEL: ComposerModelControls = {};
const NO_SUBMISSION: ComposerSubmitControls = {};

type ComposerInputProps = Pick<AssistantPorts, 'onAttachFile'> & {
  onSend: ComposerSend; disabled?: boolean; autoFocus?: boolean;
  draft?: ComposerDraftControls; model?: ComposerModelControls; submission?: ComposerSubmitControls;
  children?: (approvalMode: AssistantApprovalMode) => ReactNode;
};

type MessageFormProps = {
  name: string; label: string; composer: ReturnType<typeof useComposer>; onEdit: ((text: string) => void) | undefined; send: () => void;
  above: ReactNode; controls: ReactNode; autoFocus?: boolean | undefined; disabled?: boolean | "readonly" | undefined; placeholder?: string;
};

function MessageForm({ name, label, composer: { text, textarea, setText }, onEdit, send, above, controls, autoFocus, disabled, placeholder }: MessageFormProps) {
  const { sendShortcut } = usePersonPreferences().value;
  const change = (next: string) => {
    setText(next);
    onEdit?.(next);
  };
  return <InputGroup aria-label={name} onSubmit={event => {
    event.preventDefault();
    send();
  }}>
    {above}
    <InputGroupTextarea aria-label={label} name="message" autoFocus={autoFocus} ref={textarea} autoComplete="off" rows={1} maxLength={4000} placeholder={placeholder} value={text}
      disabled={disabled === true} readOnly={disabled === "readonly"}
      onChange={event => change(event.target.value)} onKeyDown={event => !event.currentTarget.readOnly && handleEnter(event, sendShortcut, send, change)} />
    <InputGroupAddon aria-label="Message controls">{controls}</InputGroupAddon>
  </InputGroup>;
}

type SendButtonProps = { label?: string | undefined; stop?: boolean; empty: boolean; disabled: boolean | undefined; onStop?: (() => void) | undefined };

function SendButton({ label = 'Send message', stop = false, empty, disabled, onStop }: SendButtonProps) {
  return <InputGroupButton type={stop ? "button" : "submit"} id="hub-send" data-stop-reply={stop || undefined} aria-label={stop ? "Stop reply" : label}
    disabled={disabled} aria-disabled={!stop && empty || undefined} onClick={stop ? onStop : undefined}>
    {stop ? <Square aria-hidden fill="currentColor" /> : <ArrowUp aria-hidden />}
  </InputGroupButton>;
}

type QueuedEditorProps = {
  edit: QueueEdit; disabled: boolean; children: ReactNode;
  onEdit: (text: string) => void; onSend: ComposerSend; onCancel: () => void;
};
const settlesAtOnce = () => false;
const leftQueue = (files: readonly string[]) => files.length === 0
  ? 'Original already left the queue.'
  : `Original already left the queue. ${files.join(', ')} ${files.length === 1 ? 'is' : 'are'} not attached.`;

export function QueuedMessageEditor({ edit: { item, queued, initialText, conflict }, disabled, onEdit, onSend, onCancel, children }: QueuedEditorProps) {
  const composer = useComposer({ onSend, initialText, awaitsReply: settlesAtOnce });
  const empty = !composer.text.trim();
  const send = () => { if (!disabled && !empty) void composer.send(); };
  return <div className="hub-composer-wrap" onKeyDown={event => {
    if (disabled || event.key !== 'Escape') return;
    event.preventDefault();
    onCancel();
  }}>
    {children}
    {conflict && <div role="status" className="hub-chat-notice">Changed in another window</div>}
    <MessageForm disabled={disabled && "readonly"} name={queued ? 'Edit queued message' : 'New message'} label={queued ? 'Queued message' : 'Message Relay'}
      composer={composer} onEdit={onEdit} send={send} autoFocus
      above={<>
        <div role="status" className="hub-queue-left">{!queued && leftQueue(item.attachments.map(({ name }) => name))}</div>
        {queued && item.attachments.length > 0 && <ul className="hub-files" aria-label="Attached files">{item.attachments.map(file => <FileTile key={file.id} name={file.name} />)}</ul>}
      </>}
      controls={<>
        <InputGroupButton size="sm" className="ml-auto" disabled={disabled} onClick={onCancel}>Cancel</InputGroupButton>
        <SendButton label={queued ? 'Save message' : undefined} empty={empty} disabled={disabled} />
      </>} />
  </div>;
}

type Attachments = Pick<ReturnType<typeof useAttachments>, 'pending' | 'attach' | 'drop'>;

function AttachedFiles({ composer: { files, setFiles }, attachments: { pending, attach, drop }, submission: { sending, unsentFile } }: {
  composer: ReturnType<typeof useComposer>; attachments: Attachments; submission: ComposerSubmitControls;
}) {
  if (files.length + pending.length === 0) return null;
  return <ul className="hub-files" aria-label="Attached files">
    {files.map(({ id, name, preview, stage, missing }) => <FileTile key={id} name={name} preview={preview} disabled={sending}
      problem={missing ? FILE_MISSING : unsentFile?.id === id ? unsentFile.words : undefined}
      note={stage?.state === 'spreadsheet' ? 'Added to Spreadsheets only' : undefined} onRemove={() => setFiles(current => current.filter(file => file.id !== id))} />)}
    {pending.map(({ id, source, problem }) => <FileTile key={id} name={source.name} reading={problem === undefined} problem={problem?.words}
      onRetry={problem?.retry ? () => { void attach(source, id); } : undefined} onRemove={problem && (() => drop(id))} />)}
  </ul>;
}

export function ComposerInput({ onSend, onAttachFile, disabled, autoFocus, children,
  draft: { port, initialText = '', initialApproval, onEdit } = NO_DRAFT, model: { loading: modelLoading, preference: modelPreference, accountNoticeShown } = NO_MODEL,
  submission = NO_SUBMISSION }: ComposerInputProps) {
  const { onStop, sendDisabled, settlementKey, awaitsReply } = submission;
  const fullAccessAllowed = useFullAccessAllowed();
  const composer = useComposer({ onSend, initialText, initialApproval, draft: port, settlementKey, awaitsReply, fullAccessAllowed });
  const { text, fileInput, approvalMode } = composer;
  const choice = useAssistantModelChoice();
  const [picked, setPicked] = usePickedModel(modelPreference);
  const attachments = useAttachments(composer, onAttachFile ?? readAssistantAttachment), { attaching, attach, dropFailed } = attachments;
  const empty = !text.trim(), stop = onStop !== undefined && empty;
  const missing = composer.files.some(file => file.missing);
  const blocked = disabled || submission.sending || sendDisabled || attaching || picked !== undefined || missing;
  const send = () => {
    if (blocked || empty) return;
    void composer.send(dropFailed);
  };
  const menu = (kind: ComposerMenu, label: string, trigger: ReactNode, children: ReactNode) => {
    const full = kind === 'approval' && approvalMode === 'full-access';
    return <DropdownMenu open={composer.menu === kind} onOpenChange={open => composer.setMenu(open ? kind : null)}>
      <Tooltip content={kind === 'model' ? undefined : label} {...(full ? { open: false } : {})}><DropdownMenuTrigger asChild><InputGroupButton id={`hub-${kind}-trigger`}
        size={kind === 'model' || full ? 'sm' : 'icon-sm'} aria-label={label}
        className={full ? 'hub-full-access' : undefined}
        disabled={disabled || attaching || kind === 'approval' && modelPreference === undefined}>{trigger}</InputGroupButton></DropdownMenuTrigger></Tooltip>
      <DropdownMenuContent ref={composer.popup} side="top" align="start"
        sideOffset={8} collisionAvoidance={{ side: 'none', align: 'shift' }} collisionPadding={8} className="hub-assistant-menu hub-menu" data-menu={kind}>
        <DropdownMenuGroup>{children}</DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>;
  };
  const modelMenu = () => {
    if (modelLoading) return <span className="hub-model-text"><Skeleton className="h-3.5 w-28" /></span>;
    const shown = picked ?? modelPreference, saving = picked !== undefined;
    if (shown === undefined && accountNoticeShown) return <span className="hub-model-text" />;
    const model = shown === undefined ? 'Model unavailable' : assistantModelLabel(shown.slug);
    const shownEffort = shown && ASSISTANT_EFFORT_LABELS[shown.effort];
    const label = shownEffort === undefined ? model : `${model} · ${shownEffort}`;
    if (shown === undefined || choice === undefined) return <Tooltip content={label} whenCut><span id="hub-model-text" className="hub-model-text">{label}</span></Tooltip>;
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
  const attachMenu = () => menu('attach', 'Add files', <Plus aria-hidden />,
    <DropdownMenuItem className="hub-menu-option" onSelect={() => fileInput.current?.click()}><Plus aria-hidden />{optionCopy('Attach file')}</DropdownMenuItem>);
  return <div className="hub-composer-wrap">
    {children?.(approvalMode)}
    <MessageForm name="Message composer" label="Message Relay" composer={composer} onEdit={onEdit} send={send} autoFocus={autoFocus} disabled={disabled} placeholder="Ask Relay"
      above={<><CapturedRows /><AttachedFiles composer={composer} attachments={attachments} submission={submission} /></>}
      controls={<>{attachMenu()}{approvalMenu()}{modelMenu()}<SendButton stop={stop} empty={empty} disabled={stop ? sendDisabled : blocked} onStop={onStop} /></>} />
    <input type="file" hidden ref={fileInput} onChange={event => {
      const file = event.target.files?.[0];
      event.target.value = '';
      if (file) void attach(file);
    }} />
  </div>;
}

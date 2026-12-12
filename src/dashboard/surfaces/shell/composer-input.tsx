import { useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { ArrowUp, ChevronDown, Hand, Paperclip, Mic, Plus, ShieldAlert, Square, X } from 'lucide-react';
import { Button, FailureNotice, Skeleton, InputGroup, InputGroupTextarea, InputGroupAddon, InputGroupButton, DropdownMenu, DropdownMenuTrigger,
  DropdownMenuContent, DropdownMenuGroup, DropdownMenuLabel, DropdownMenuItem, DropdownMenuRadioGroup,
  DropdownMenuRadioItem, DropdownMenuSeparator } from '../../ds/ui.js';
import { ASSISTANT_APPROVALS, ASSISTANT_MODEL, composerEnterAction, useComposer, type ComposerMenu, type ComposerValue, type ComposerDraftPort } from './composer-model.js';
import { readAssistantAttachment, type AssistantFile, type AssistantPorts } from './assistant-panel-model.js';
import { useAssistantModelChoice, type AssistantModelChoice } from './assistant-approval-model.js';
import './composer-input.css';
import { usePersonPreferences } from '../../lib/person-preferences.js';
import { AssistantApprovalModeSchema, type AssistantModelPreferenceView } from '../../../models/dashboard/assistant.js';
import { ASSISTANT_EFFORT_LABELS, AssistantModelPreferenceSchema, assistantModelLabel, type AssistantModelPreference } from '../../../models/config/assistant-model-preference.js';

type Composer = ReturnType<typeof useComposer>;
type ModelPreference = AssistantModelPreferenceView['preference'];
type MenuShared = Readonly<{ composer: Composer; focusOnClose: RefObject<boolean>; disabledFor: (kind: ComposerMenu) => boolean }>;

function MenuButton({ kind, label, trigger, children, size = 'icon-sm', className, shared }: { kind: ComposerMenu; label: string; trigger: ReactNode; children: ReactNode; size?: 'sm' | 'icon-sm'; className?: string; shared: MenuShared }) {
  const { composer, focusOnClose } = shared;
  return <DropdownMenu open={composer.menu === kind} onOpenChange={open => { if (open) focusOnClose.current = false; composer.setMenu(open ? kind : null); }}>
    <DropdownMenuTrigger asChild><InputGroupButton id={`hub-${kind}-trigger`} size={size} className={className} aria-label={label} title={label} disabled={shared.disabledFor(kind)}>{trigger}</InputGroupButton></DropdownMenuTrigger>
    <DropdownMenuContent ref={composer.popup} finalFocus={() => kind === 'voice' && focusOnClose.current ? composer.textarea.current : true} side="top" align="start" sideOffset={8} collisionAvoidance={{ side: 'none', align: 'shift' }} collisionPadding={8} className="hub-assistant-menu hub-menu" data-menu={kind}>
      <DropdownMenuGroup>{children}</DropdownMenuGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}

function usePickedModel(modelPreference: ModelPreference) {
  const [picked, setPicked] = useState<AssistantModelPreference>();
  const [pickedFor, setPickedFor] = useState(modelPreference);
  if (pickedFor !== modelPreference) { setPickedFor(modelPreference); setPicked(undefined); }
  return [picked, setPicked] as const;
}

function modelText(preview: boolean, shown: AssistantModelPreference | undefined, effort: string) {
  const model = preview ? ASSISTANT_MODEL : shown === undefined ? 'Model unavailable' : assistantModelLabel(shown.slug);
  const displayedEffort = preview ? effort : shown === undefined ? undefined : ASSISTANT_EFFORT_LABELS[shown.effort];
  return { model, effort: displayedEffort, label: displayedEffort === undefined ? model : `${model} · ${displayedEffort}` };
}

function OptionCopy({ label, description }: { label: string; description: string }) {
  return <span className="hub-option-copy"><span>{label}</span><small>{description}</small></span>;
}

function ModelMenu({ shown, saving, text, models, choose, shared }: { shown: AssistantModelPreference; saving: boolean; text: ReturnType<typeof modelText>; models: AssistantModelChoice['models']; choose: (next: AssistantModelPreference) => void; shared: MenuShared }) {
  return <MenuButton kind="model" label={`Model: ${text.model}, ${text.effort} effort`} trigger={<><span>{text.model}</span><span className="hub-effort">{text.effort}</span><ChevronDown aria-hidden /></>} size="sm" shared={shared}>
    <DropdownMenuLabel className="hub-menu-title">Select model</DropdownMenuLabel>
    <DropdownMenuRadioGroup value={shown.slug} onValueChange={slug => { if (slug !== shown.slug) choose({ slug, effort: shown.effort }); }}>
      {models.map(model => <DropdownMenuRadioItem closeOnClick disabled={saving} className="hub-menu-option" key={model.slug} value={model.slug}><span className="hub-option-copy">{assistantModelLabel(model.slug)}</span></DropdownMenuRadioItem>)}
    </DropdownMenuRadioGroup>
    <DropdownMenuSeparator className="hub-menu-separator" />
    <DropdownMenuLabel className="hub-menu-title">Thinking effort</DropdownMenuLabel>
    <DropdownMenuRadioGroup value={shown.effort} onValueChange={value => { const effort = AssistantModelPreferenceSchema.shape.effort.parse(value); if (effort !== shown.effort) choose({ slug: shown.slug, effort }); }}>
      {Object.entries(ASSISTANT_EFFORT_LABELS).map(([value, label]) => <DropdownMenuRadioItem closeOnClick disabled={saving} className="hub-menu-option" key={value} value={value}><span className="hub-option-copy">{label}</span></DropdownMenuRadioItem>)}
    </DropdownMenuRadioGroup>
  </MenuButton>;
}
function useAttachments(composer: Composer) {
  const [error, setError] = useState<string | null>(null);
  const [attaching, setAttaching] = useState(false);
  const sources = useRef(new Map<string, File>());
  async function attach(load: () => Promise<AssistantFile | null | void>, source?: File, replaces?: string) {
    setAttaching(true); setError(null);
    try {
      const file = await load();
      if (file) { if (source) sources.current.set(file.id, source); composer.setFiles(files => [...files.filter(existing => existing.id !== file.id && existing.id !== replaces), file]); }
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not attach the file. Try again.'); }
    finally { setAttaching(false); composer.textarea.current?.focus(); }
  }
  return { error, attaching, sources, attach };
}

type Attachments = ReturnType<typeof useAttachments>;

function AttachmentRow({ file, composer, attachments, onAttachFile }: { file: AssistantFile; composer: Composer; attachments: Attachments; onAttachFile: AssistantPorts['onAttachFile'] }) {
  const retry = () => { const source = attachments.sources.current.get(file.id)!; void attachments.attach(() => onAttachFile!(source), source, file.id); };
  return <div className="hub-attachment" data-stage={file.stage?.state}><Paperclip aria-hidden /><span>{file.name}</span>
    {file.stage?.state === 'spreadsheet' && <small className="hub-caption">Added to Spreadsheets only. Not sent to the assistant.</small>}
    {file.stage?.state === 'failed' && <><small className="hub-attachment-failure" role="alert">{file.stage.message}</small>
      {attachments.sources.current.has(file.id) && onAttachFile && <Button variant="secondary" type="button" disabled={attachments.attaching} onClick={retry}>Retry</Button>}</>}
    <button className="hub-icon" type="button" aria-label={`Remove attachment ${file.name}`} onClick={() => composer.setFiles(files => files.filter(existing => existing.id !== file.id))}><X aria-hidden /></button></div>;
}

function ApprovalMenu({ composer, fullAccessAllowed, shared }: { composer: Composer; fullAccessAllowed: boolean; shared: MenuShared }) {
  const approvals = fullAccessAllowed ? AssistantApprovalModeSchema.options : ['ask'] as const;
  const { approvalMode, setApprovalMode } = composer;
  const { label: approval } = ASSISTANT_APPROVALS[approvalMode];
  const full = approvalMode === 'full-access';
  return <MenuButton kind="approval" label={approval} trigger={<>{full ? <ShieldAlert aria-hidden /> : <Hand aria-hidden />}<span>{approval}</span></>} size="sm" className={full ? 'hub-full-access' : undefined} shared={shared}>
    <DropdownMenuLabel className="hub-menu-title">How should Relay actions be approved?</DropdownMenuLabel>
    <DropdownMenuRadioGroup value={approvalMode} onValueChange={value => setApprovalMode(AssistantApprovalModeSchema.parse(value))}>
      {approvals.map(mode => <DropdownMenuRadioItem closeOnClick className="hub-menu-option" key={mode} value={mode}><OptionCopy label={ASSISTANT_APPROVALS[mode].label} description={ASSISTANT_APPROVALS[mode].description} /></DropdownMenuRadioItem>)}
    </DropdownMenuRadioGroup>
  </MenuButton>;
}

function AttachMenu({ preview, composer, shared }: { preview: boolean; composer: Composer; shared: MenuShared }) {
  return <MenuButton kind="attach" label="Add files" trigger={<Plus aria-hidden />} shared={shared}>
    {preview && <DropdownMenuLabel className="hub-menu-title">Add to this chat</DropdownMenuLabel>}
    <DropdownMenuItem className="hub-menu-option" onSelect={() => composer.fileInput.current?.click()}><Plus aria-hidden /><OptionCopy label="Attach file" description="Images, spreadsheets and documents" /></DropdownMenuItem>
  </MenuButton>;
}

function VoiceMenu({ composer, shared }: { composer: Composer; shared: MenuShared }) {
  return <MenuButton kind="voice" label="Voice input" trigger={<Mic aria-hidden />} shared={shared}>
    <DropdownMenuLabel className="hub-menu-title">Voice input</DropdownMenuLabel><p className="hub-caption hub-voice-note">Voice recording is simulated in this UI mock.</p>
    <DropdownMenuItem className="hub-menu-option" onSelect={() => { shared.focusOnClose.current = true; composer.setText('Check the current employment details for Alex Rivera.'); }}><Mic aria-hidden /><OptionCopy label="Use sample transcript" description="Add a sample request to the composer" /></DropdownMenuItem>
  </MenuButton>;
}

function ModelControl({ preview, modelLoading, modelPreference, picked, setPicked, composer, shared }: {
  preview: boolean; modelLoading: boolean; modelPreference: ModelPreference; picked: AssistantModelPreference | undefined;
  setPicked: (next: AssistantModelPreference | undefined) => void; composer: Composer; shared: MenuShared;
}) {
  const choice = useAssistantModelChoice();
  const shown = picked ?? modelPreference;
  const text = modelText(preview, shown, composer.effort);
  if (modelLoading) return <span className="hub-model-text"><Skeleton className="h-3.5 w-28" /></span>;
  if (preview || shown === undefined || choice === undefined) return <span id="hub-model-text" className="hub-model-text" title={text.label}>{text.label}</span>;
  const choose = (next: AssistantModelPreference) => { setPicked(next); void choice.choose(next).finally(() => setPicked(undefined)); };
  return <ModelMenu shown={shown} saving={picked !== undefined} text={text} models={choice.models} choose={choose} shared={shared} />;
}

function menuDisabled(kind: ComposerMenu, state: { disabled: boolean; attaching: boolean; preview: boolean; modelPreference: ModelPreference }): boolean {
  if (state.disabled || state.attaching || state.preview || kind === 'attach' || kind === 'model') return state.disabled || state.attaching;
  return !(kind === 'approval' && state.modelPreference !== undefined);
}

function handleEnter(event: KeyboardEvent<HTMLTextAreaElement>, sendShortcut: Parameters<typeof composerEnterAction>[0], send: () => void, setText: (next: string) => void): void {
  const action = composerEnterAction(sendShortcut, event.nativeEvent);
  if (action === 'native') return;
  event.preventDefault();
  if (action === 'send') { send(); return; }
  const field = event.currentTarget, start = field.selectionStart, next = `${field.value.slice(0, start)}\n${field.value.slice(field.selectionEnd)}`;
  flushSync(() => setText(next));
  field.setSelectionRange(start + 1, start + 1);
}

function SendButton({ stop, onStop, sendDisabled, blocked, empty }: { stop: boolean; onStop: (() => void) | undefined; sendDisabled: boolean; blocked: boolean; empty: boolean }) {
  return <InputGroupButton type={stop ? "button" : "submit"} id="hub-send" data-stop-reply={stop || undefined} aria-label={stop ? "Stop reply" : "Send message"}
    disabled={stop ? sendDisabled : blocked} aria-disabled={!stop && empty || undefined} onClick={stop ? onStop : undefined}>
    {stop ? <Square aria-hidden fill="currentColor" /> : <ArrowUp aria-hidden />}
  </InputGroupButton>;
}

export function ComposerInput({ onSend, onStop, onAttachFile, disabled = false, sendDisabled = false, initialText = '', autoFocus = false, draft, preview = true, onEdit, settlementKey, modelLoading = false, modelPreference }: AssistantPorts & {
  modelLoading?: boolean; modelPreference?: AssistantModelPreferenceView['preference']; settlementKey?: string; preview?: boolean; onEdit?: (value: string) => void; onSend: (value: ComposerValue) => Promise<boolean>; disabled?: boolean; initialText?: string; autoFocus?: boolean; draft?: ComposerDraftPort;
  onStop?: () => void; sendDisabled?: boolean;
}) {
  const preferences = usePersonPreferences();
  const { sendShortcut, assistantFullAccess } = preferences.value;
  const fullAccessAllowed = assistantFullAccess && (preferences.state === 'ready' || preferences.state === 'saving');
  const composer = useComposer({ onSend, initialText, draft, settlementKey, fullAccessAllowed });
  const id = useId();
  const [picked, setPicked] = usePickedModel(modelPreference);
  const focusOnClose = useRef(false);
  const attachments = useAttachments(composer);
  const empty = !composer.text.trim(), stop = onStop !== undefined && empty;
  const blocked = disabled || sendDisabled || attachments.attaching || picked !== undefined;
  const send = () => { if (!blocked && !empty) void composer.send(); };
  const shared: MenuShared = { composer, focusOnClose, disabledFor: kind => menuDisabled(kind, { disabled, attaching: attachments.attaching, preview, modelPreference }) };
  const setText = (next: string) => { composer.setText(next); onEdit?.(next); };
  return <div className="hub-composer-wrap">
    <InputGroup aria-label="Message composer" onSubmit={event => { event.preventDefault(); send(); }}>
      {composer.files.map(file => <AttachmentRow key={file.id} file={file} composer={composer} attachments={attachments} onAttachFile={onAttachFile} />)}
      <label className="hub-sr-only" htmlFor={id}>Message Relay</label>
      <InputGroupTextarea id={id} name="message" autoFocus={autoFocus} ref={composer.textarea} autoComplete="off" rows={1} maxLength={4000} placeholder="Ask Relay" value={composer.text} disabled={disabled}
        onChange={event => setText(event.target.value)} onKeyDown={event => handleEnter(event, sendShortcut, send, setText)} />
      <InputGroupAddon aria-label="Message controls">
        <AttachMenu preview={preview} composer={composer} shared={shared} />
        <ApprovalMenu composer={composer} fullAccessAllowed={fullAccessAllowed} shared={shared} />
        <ModelControl preview={preview} modelLoading={modelLoading} modelPreference={modelPreference} picked={picked} setPicked={setPicked} composer={composer} shared={shared} />
        {preview && <VoiceMenu composer={composer} shared={shared} />}
        <SendButton stop={stop} onStop={onStop} sendDisabled={sendDisabled} blocked={blocked} empty={empty} />
      </InputGroupAddon>
    </InputGroup>
    <input type="file" hidden ref={composer.fileInput} onChange={event => {
      const file = event.target.files?.[0]; event.target.value = '';
      if (file) void attachments.attach(() => onAttachFile ? onAttachFile(file) : readAssistantAttachment(file), file);
    }} />
    {attachments.error ? <FailureNotice className="hub-composer-error mt-2" sentence={attachments.error} /> : null}
  </div>;
}

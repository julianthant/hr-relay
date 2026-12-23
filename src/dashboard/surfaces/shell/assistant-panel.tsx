import { ASSISTANT_UNKNOWN_NOTICE, assistantHistoryState, assistantSetupCommand } from "../assistant/assistant-model.js";
import { originLabel, type AssistantOrigin } from "../assistant/assistant-origin-model.js";
import { AssistantReplyParts, ThreadNotice } from "../assistant/assistant-reply-parts.js";
import type { useAssistantController } from "../assistant/assistant-controller-model.js";
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, type ComponentProps, type HTMLAttributes, type ReactNode, type RefObject } from 'react';
import { ArrowDown, History, Paperclip, Plus, X } from "lucide-react";
import { AssistantAttachments, AssistantReply, AssistantText, QueuedAssistantMessage } from "./assistant-thread.js";
import { Button, FailureNotice, Skeleton, Tooltip } from '../../ds/ui.js';
import { READ_ONLY_REASONS } from '../../state/dashboard-access-model.js';
import type { ComposerDraftPort, ComposerValue } from './composer-model.js';
import { ComposerInput } from './composer-input.js';
import { useAssistantPanel, type AssistantConversationPort, type AssistantFile, type AssistantPorts } from './assistant-panel-model.js';
import { assistantActivity, focusAssistant, focusAssistantPanel } from './assistant-launcher-model.js';
import { appSymbolSvg } from './app-logo.js';
import './assistant-panel.css';
import type { AssistantDataTarget, AssistantModelPreferenceView } from '../../../models/dashboard/assistant.js';

export function AssistantFileChip({ file }: { file: AssistantFile }) {
  return <div className="hub-file-chip"><Paperclip aria-hidden /><span>{file.name}<small>{file.status} spreadsheet</small></span></div>;
}
const EMPTY_CHAT_MARK = { __html: appSymbolSvg(72) };
function EmptyChat() {
  return <div className="m-auto flex flex-col items-center gap-5 text-center">
    <span className="flex text-ui-muted opacity-50" dangerouslySetInnerHTML={EMPTY_CHAT_MARK} />
    <span className="ds-text-display">How can I help?</span>
  </div>;
}
function TranscriptSkeleton() {
  return <div role="status" aria-label="Loading chat" className="hub-transcript-skeleton">
    <div className="hub-message operator"><Skeleton className="h-4 w-36" /></div>
    <div className="hub-assistant-line"><div className="hub-message"><Skeleton className="mb-2 h-4 w-full" /><Skeleton className="mb-2 h-4 w-11/12" /><Skeleton className="h-4 w-2/3" /></div></div>
  </div>;
}
function ChatUnavailable({ onRetry }: { onRetry: (() => void) | undefined }) {
  const retry = onRetry && (() => {
    focusAssistant();
    onRetry();
  });
  return <FailureNotice empty className="h-auto flex-1" sentence="Could not load chat history" action={retry && { label: 'Retry', onClick: retry }} />;
}
type Served = ReturnType<typeof useAssistantController>;
type Model = ReturnType<typeof useAssistantPanel>;
type Message = Served["state"]["messages"][number];
type Sessions = ReadonlyMap<string, NonNullable<Served["state"]["sessions"]>[number]>;
type OpenTarget = (target: AssistantDataTarget) => void;

function OriginNote({ label }: { label: string | undefined }) {
  return label === undefined ? null : <span className="hub-caption block" data-assistant-origin="">{label}</span>;
}

function transcriptMessage(
  message: Message,
  sessions: Sessions,
  actions: Readonly<{ onOpen: OpenTarget; onStop: ComponentProps<typeof AssistantReplyParts>["onStop"] }>,
  currentOrigin: AssistantOrigin,
) {
  const origin = originLabel(message.origin, currentOrigin);
  if (message.role === 'operator') {
    return <div className="hub-message operator"><OriginNote label={origin} />{message.text}<AssistantAttachments files={message.attachments} /></div>;
  }
  if (message.code !== undefined) return message.code === 'ASSISTANT_CANCELLED'
    ? <AssistantReply><OriginNote label={origin} /><ThreadNotice role="status">{message.text}</ThreadNotice></AssistantReply> : null;
  if (message.parts === undefined) return <><OriginNote label={origin} /><AssistantText text={message.text} /></>;
  return <><OriginNote label={origin} />
    <AssistantReplyParts parts={message.parts} proposal={message.proposal} sessions={sessions} onOpen={actions.onOpen} onStop={actions.onStop} /></>;
}

function justSent(messages: readonly Message[], waiting: boolean): readonly Message[] {
  const sent = messages.findLastIndex(message => message.role === 'operator');
  const answered = !waiting && sent < messages.length - 1;
  return sent < 0 || answered ? [] : messages.slice(sent);
}

function queuedMessages({ queue, state, currentOrigin }: Served, model: Model, panel: RefObject<HTMLElement | null>) {
  return queue && state.turnQueue?.items.map(item => <QueuedAssistantMessage key={item.messageId} item={item} disabled={model.busy}
    origin={originLabel(state.queuedOrigins?.[item.messageId], currentOrigin)}
    onEdit={message => model.changeQueue(() => queue.editQueued(item.messageId, message))}
    onRemove={() => { void model.changeQueue(() => queue.removeQueued(item.messageId)).then(removed => {
      if (removed) panel.current?.querySelector<HTMLTextAreaElement>('textarea[name="message"]')?.focus();
    }); }} />);
}

function turnNotices(served: Served, lastMessage: Message | undefined, historyNotice: string | false | undefined, error: string | null) {
  const { turn, draft } = served.state;
  const retry = turn.state === 'failed' && served.accountAvailable && draft === turn.prompt ? { label: 'Retry', onClick: () => served.onAction({ type: 'retry' }) } : undefined;
  return <>
    {lastMessage?.role === 'assistant' && lastMessage.code !== undefined && lastMessage.code !== 'ASSISTANT_CANCELLED' && <FailureNotice sentence={lastMessage.text} />}
    {turn.state === 'failed' && <FailureNotice sentence="Reply unavailable." action={retry} />}
    {turn.state === 'unknown' && <ThreadNotice role="alert">{ASSISTANT_UNKNOWN_NOTICE}</ThreadNotice>}
    {turn.state === 'cancelled' && <ThreadNotice role="status">Reply cancelled. Your request is kept.</ThreadNotice>}
    {historyNotice && <ThreadNotice role="status">{historyNotice}</ThreadNotice>}
    {error ? <ThreadNotice role="alert">{error}</ThreadNotice> : null}
  </>;
}

const showsAccountLine = ({ readOnlyReason, accountAvailable, accountAction }: Served) =>
  readOnlyReason !== READ_ONLY_REASONS.sample && !accountAvailable && accountAction !== undefined;

function accountNotice({ accountAvailable, accountAction, accountRetry, accountNotice: sentence, readOnlyReason }: Served, onOpenSettings: ((section?: string, target?: string) => void) | undefined) {
  if (accountAvailable || accountAction === undefined) return null;
  if (readOnlyReason === READ_ONLY_REASONS.sample) return <span className="sr-only">{sentence}</span>;
  const action = accountAction === 'retry' ? { label: 'Retry', onClick: accountRetry }
    : onOpenSettings && { label: readOnlyReason !== undefined ? 'View connection settings' : accountAction === 'sign-in' ? 'Sign in' : 'Open Settings', onClick: () => onOpenSettings('general', 'chatgpt.account') };
  return <FailureNotice className="mx-3 mb-2" sentence={sentence} action={action} />;
}

const returnToRun = (onReturn: (() => void) | undefined) => onReturn && <div className="mx-3 mb-2 flex items-center justify-between gap-3">
  <span role="status" className="hub-caption">Your run is kept.</span><Button size="sm" onClick={onReturn}>Back to run</Button>
</div>;

const headerAction = (label: string, glyph: ReactNode, onClick: (() => void) | undefined, disabled = !onClick) =>
  <button type="button" className="hub-icon" aria-label={label} onClick={onClick} disabled={disabled}>{glyph}</button>;

type AssistantPanelHistory = { loading?: boolean; notice?: string; onRetry?: () => void; modelPreference?: AssistantModelPreferenceView['preference'] };
type AssistantPanelControls = {
  title?: string; headerProps?: HTMLAttributes<HTMLElement>; onClose?: () => void; onChats?: () => void; onNewChat?: () => void; onRename?: () => void;
  onOpenSettings?: (section?: string, target?: string) => void; onOpenTarget?: OpenTarget; onAutomaticTitle?: (title: string) => void;
  onReturnToRun?: () => void;
};
const NO_HISTORY: AssistantPanelHistory = {};
const NO_CONTROLS: AssistantPanelControls = {};

export function AssistantPanel({ served, conversationPort, draft, onAttachFile, onRegisterSpreadsheet, onSendMessage, initialText,
  history: { loading: historyLoading, notice: historyNotice, onRetry, modelPreference } = NO_HISTORY,
  controls: { title, headerProps, onClose, onChats, onNewChat, onRename, onOpenSettings, onOpenTarget, onAutomaticTitle, onReturnToRun } = NO_CONTROLS }: AssistantPorts & {
  served: Served; conversationPort: AssistantConversationPort; draft?: ComposerDraftPort; onSendMessage?: () => void; initialText?: string;
  history?: AssistantPanelHistory; controls?: AssistantPanelControls;
}) {
  const loading = historyLoading === true;
  const model = useAssistantPanel({ conversationPort, served, ports: { onAttachFile, onRegisterSpreadsheet } });
  const { conversation, transcript, busy } = model;
  const { state, queue } = served;
  const { messages, turn, turnQueue, crossCheck } = state;
  const panel = useRef<HTMLElement>(null);
  const wasAtLatest = useRef(true);
  useLayoutEffect(() => {
    const element = transcript.current;
    if (element && wasAtLatest.current) element.scrollTop = element.scrollHeight;
    const shell = panel.current?.closest<HTMLElement>("#hub-shell-assistant");
    if (shell && document.activeElement === shell) focusAssistantPanel(shell);
  }, [conversation, state, transcript]);
  const firstPrompt = messages.find(message => message.role === 'operator')?.text;
  const settled = messages.some(message => message.role === 'assistant');
  useEffect(() => { if (title === 'New chat' && settled && firstPrompt !== undefined) onAutomaticTitle?.(firstPrompt.slice(0, 55)); }, [title, settled, firstPrompt, onAutomaticTitle]);
  const activeId = turnQueue?.activeId;
  const stopTurn = queue === undefined || activeId == null ? undefined : () => { void model.stopTurn(() => queue.stopTurn(activeId)); };
  const waiting = turn.state === 'waiting' || activeId != null;
  const sessions = useMemo(() => new Map(state.sessions?.map(view => [view.runId, view])), [state.sessions]);
  const phase = waiting ? 'waiting' : turn.state === 'failed' || turn.state === 'unknown' ? 'failed' : 'settled';
  useEffect(() => { assistantActivity.report(phase); }, [phase]);
  const awaitsReply = (text: string) => queue === undefined || assistantSetupCommand(text) !== undefined;
  const onSend = async (value: ComposerValue) => {
    if (served.readOnlyReason !== undefined || model.refuseAttachments(value)) return false;
    onSendMessage?.();
    return await model.send(value) && !awaitsReply(value.text);
  };
  const onScroll = () => {
    model.onScroll();
    const element = transcript.current;
    if (element) wasAtLatest.current = element.scrollHeight - element.clientHeight - element.scrollTop < 48;
  };
  const onOpen: OpenTarget = target => onOpenTarget?.(target);
  const onStop: ComponentProps<typeof AssistantReplyParts>["onStop"] = stop => { void served.stop(stop); };
  const progress = () => {
    if (crossCheck) return <AssistantReplyParts parts={[]} crossCheck={{ ...crossCheck, onStop: crossCheck.messageId === activeId ? stopTurn : undefined }} onOpen={onOpen} onStop={onStop} />;
    return waiting && <AssistantReply><div className="hub-typing" role="status"><span className="hub-typing-dots" aria-hidden><i /><i /><i /></span><span>Preparing a reply…</span></div></AssistantReply>;
  };
  const thread = () => {
    const historyFailed = assistantHistoryState(loading, historyNotice) === 'failed';
    const shown = historyFailed ? justSent(messages, waiting) : messages;
    const files = historyFailed ? [] : conversation.files.filter(file => file.status !== 'Attached');
    return <>
      {historyFailed && <ChatUnavailable onRetry={onRetry} />}
      {!historyFailed && messages.length === 0 && !turnQueue?.items.length ? <EmptyChat /> : null}
      {shown.map(message => <Fragment key={message.id}>{transcriptMessage(message, sessions, { onOpen, onStop }, served.currentOrigin)}</Fragment>)}
      {files.map(file => <AssistantFileChip key={file.id} file={file} />)}
      {(waiting || !historyFailed) && progress()}
      {queuedMessages(served, model, panel)}
      {turnNotices(served, shown.at(-1), !historyFailed && historyNotice, model.error)}
    </>;
  };
  const header = () => <header {...headerProps} className="hub-panel-header"><div className="hub-panel-title">
    <Tooltip content={title ?? conversation.title} whenCut><button type="button" className="hub-chat-title hub-plain" onClick={onRename} disabled={!onRename || loading}>
      {loading ? <Skeleton className="h-4 w-28" /> : <span>{title ?? conversation.title}</span>}</button></Tooltip></div>
    <div className="hub-header-actions">{headerAction("History", <History aria-hidden />, onChats)}
      {headerAction("New chat", <Plus aria-hidden />, () => { if (onNewChat) onNewChat(); else model.newChat(); }, busy || served.readOnlyReason !== undefined)}
      {headerAction("Close assistant", <X aria-hidden />, onClose)}</div>
  </header>;
  const composer = () => <ComposerInput key={conversation.id} preview={false} onSend={onSend} onAttachFile={onAttachFile && model.attachFile}
    model={{ loading, preference: modelPreference, accountNoticeShown: showsAccountLine(served) }} draft={{ port: draft, initialText, onEdit: value => served.onAction({ type: 'edit', value }) }}
    disabled={turn.state === 'unknown' || !served.canCompose} submission={{ onStop: crossCheck === undefined ? stopTurn : undefined, sending: busy, sendDisabled: turn.state === 'waiting', awaitsReply,
      settlementKey: messages.findLast(message => message.role === 'assistant' && (queue === undefined || message.id.startsWith('assistant-')))?.id }} />;
  return <section ref={panel} id="hub-panel-assistant" className="hub-assistant-panel" role="region" aria-label="Relay assistant" data-source="served" data-turn-active={waiting || undefined}>
    {header()}
    <div className="hub-panel-content">
      <div className="hub-thread-wrap"><div className="hub-transcript" ref={transcript} role="log" aria-label="Assistant conversation" onScroll={onScroll}>
        {loading ? <TranscriptSkeleton /> : thread()}
      </div>{model.showLatest ? <button type="button" className="hub-scroll-bottom" aria-label="Scroll to latest message" onClick={() => { wasAtLatest.current = true; model.latest(); }}><ArrowDown aria-hidden /></button> : null}</div>
      {!loading && accountNotice(served, onOpenSettings)}
      {returnToRun(onReturnToRun)}
      {composer()}
    </div>
  </section>;
}

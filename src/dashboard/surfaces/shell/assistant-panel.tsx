import { ASSISTANT_UNKNOWN_NOTICE, assistantHistoryState, assistantSetupCommand } from "../assistant/assistant-model.js";
import { AssistantReplyParts } from "../assistant/assistant-reply-parts.js";
import type { useAssistantController } from "../assistant/assistant-controller-model.js";
import { useEffect, useLayoutEffect, useMemo, useRef, type HTMLAttributes, type RefObject } from 'react';
import { ArrowDown, History, Paperclip, Plus, X } from "lucide-react";
import { AssistantAttachments, AssistantReply, AssistantText, QueuedAssistantMessage } from "./assistant-thread.js";
import { FailureNotice, Skeleton } from '../../ds/ui.js';
import type { ComposerDraftPort, ComposerValue } from './composer-model.js';
import { ComposerInput } from './composer-input.js';
import { useAssistantPanel, type AssistantConversationPort, type AssistantFile, type AssistantPorts } from './assistant-panel-model.js';
import { assistantActivity, type AssistantTurnPhase } from './assistant-launcher-model.js';
import './assistant-panel.css';
import type { AssistantDataTarget, AssistantModelPreferenceView } from '../../../models/dashboard/assistant.js';

export function AssistantFileChip({ file }: { file: AssistantFile }) {
  return <div className="hub-file-chip"><Paperclip aria-hidden /><span>{file.name}<small>{file.status} spreadsheet</small></span></div>;
}
function TranscriptSkeleton() {
  return <div role="status" aria-label="Loading chat" className="hub-transcript-skeleton">
    <div className="hub-message operator"><Skeleton className="h-4 w-36" /></div>
    <div className="hub-assistant-line"><div className="hub-message"><Skeleton className="mb-2 h-4 w-full" /><Skeleton className="mb-2 h-4 w-11/12" /><Skeleton className="h-4 w-2/3" /></div></div>
  </div>;
}
type Served = ReturnType<typeof useAssistantController>;
type Model = ReturnType<typeof useAssistantPanel>;
type Message = Served["state"]["messages"][number];
type Sessions = ReadonlyMap<string, NonNullable<Served["state"]["sessions"]>[number]>;
type OpenTarget = ((target: AssistantDataTarget) => void) | undefined;

function TranscriptMessage({ message, sessions, served, onOpenTarget }: { message: Message; sessions: Sessions; served: Served; onOpenTarget: OpenTarget }) {
  if (message.role === 'assistant' && message.code !== undefined) {
    return message.code === 'ASSISTANT_CANCELLED' ? <AssistantReply><span className="hub-caption">{message.text}</span></AssistantReply> : null;
  }
  if (message.role === 'assistant' && message.parts !== undefined) return <AssistantReplyParts parts={message.parts} sessions={sessions} onOpen={target => onOpenTarget?.(target)} onStop={stop => { void served.stop(stop); }} />;
  if (message.role === 'operator') return <div className="hub-message operator">{message.text}<AssistantAttachments files={message.attachments} /></div>;
  return <AssistantReply><AssistantText text={message.text} /></AssistantReply>;
}

function TypingReply() {
  return <AssistantReply><div className="hub-typing" role="status"><span className="hub-typing-dots" aria-hidden><i /><i /><i /></span><span>Preparing a reply…</span></div></AssistantReply>;
}

function TurnProgress({ served, stopTurn, waiting, onOpenTarget }: { served: Served; stopTurn: (() => void) | undefined; waiting: boolean; onOpenTarget: OpenTarget }) {
  const crossCheck = served.state.crossCheck;
  if (crossCheck) {
    return <AssistantReplyParts parts={[]} crossCheck={{ ...crossCheck, onStop: crossCheck.messageId === served.state.turnQueue?.activeId ? stopTurn : undefined }}
      onOpen={target => onOpenTarget?.(target)} onStop={stop => { void served.stop(stop); }} />;
  }
  return waiting ? <TypingReply /> : null;
}

function QueuedMessages({ served, model, panel }: { served: Served; model: Model; panel: RefObject<HTMLElement | null> }) {
  const queue = served.queue;
  if (queue === undefined) return null;
  return <>{served.state.turnQueue?.items.map(item => <QueuedAssistantMessage key={item.messageId} item={item} disabled={model.busy}
    onEdit={message => model.changeQueue(() => queue.editQueued(item.messageId, message))}
    onRemove={() => { void model.changeQueue(() => queue.removeQueued(item.messageId)).then(removed => {
      if (removed) panel.current?.querySelector<HTMLTextAreaElement>('textarea[name="message"]')?.focus();
    }); }} />)}</>;
}

function TurnNotices({ served, historyNotice, historyFailed, error }: { served: Served; historyNotice: string | undefined; historyFailed: boolean; error: string | null }) {
  const turn = served.state.turn;
  const lastMessage = served.state.messages.at(-1);
  const lastRefusal = lastMessage?.role === 'assistant' && lastMessage.code !== undefined && lastMessage.code !== 'ASSISTANT_CANCELLED' ? lastMessage.text : undefined;
  const retry = turn.state === 'failed' && served.accountAvailable && served.state.draft === turn.prompt ? { label: 'Retry', onClick: () => served.onAction({ type: 'retry' }) } : undefined;
  return <>
    {lastRefusal !== undefined && <FailureNotice sentence={lastRefusal} />}
    {turn.state === 'failed' && <FailureNotice sentence="Reply unavailable." action={retry} />}
    {turn.state === 'unknown' && <p className="hub-footer-status" role="alert">{ASSISTANT_UNKNOWN_NOTICE}</p>}
    {turn.state === 'cancelled' && <p className="hub-caption" role="status">Reply cancelled. Your request is kept; send it again when ready.</p>}
    {historyNotice && !historyFailed && <p role="status" className="hub-caption">{historyNotice}</p>}
    {error ? <p role="alert" className="hub-footer-status">{error}</p> : null}
  </>;
}

function TranscriptBody({ served, model, panel, sessions, stopTurn, waiting, historyNotice, historyFailed, onOpenTarget }: {
  served: Served; model: Model; panel: RefObject<HTMLElement | null>; sessions: Sessions; stopTurn: (() => void) | undefined; waiting: boolean;
  historyNotice: string | undefined; historyFailed: boolean; onOpenTarget: OpenTarget;
}) {
  const empty = !historyFailed && served.state.messages.length === 0 && !served.state.turnQueue?.items.length;
  return <>
    {historyFailed && <FailureNotice sentence="Couldn't load chat history." action={{ label: 'Reload', onClick: () => window.location.reload() }} />}
    {empty ? <div className="hub-empty"><strong>How can I help?</strong>Ask about a record or describe what you want to do.</div> : null}
    {served.state.messages.map(message => <TranscriptMessage key={message.id} message={message} sessions={sessions} served={served} onOpenTarget={onOpenTarget} />)}
    {model.conversation.files.filter(file => file.status !== 'Attached').map(file => <AssistantFileChip key={file.id} file={file} />)}
    <TurnProgress served={served} stopTurn={stopTurn} waiting={waiting} onOpenTarget={onOpenTarget} />
    <QueuedMessages served={served} model={model} panel={panel} />
    <TurnNotices served={served} historyNotice={historyNotice} historyFailed={historyFailed} error={model.error} />
  </>;
}

function AccountNotice({ served, loading, onOpenSettings }: { served: Served; loading: boolean; onOpenSettings: ((section?: string, target?: string) => void) | undefined }) {
  const accountLoading = !served.accountAvailable && served.accountAction === undefined;
  if (served.accountAvailable || accountLoading || loading) return null;
  const action = served.accountAction === 'retry' ? { label: 'Retry', onClick: served.accountRetry }
    : onOpenSettings && served.accountAction ? { label: served.accountAction === 'sign-in' ? 'Sign in' : 'Open Settings', onClick: () => onOpenSettings('general', 'chatgpt.account') } : undefined;
  return <FailureNotice className="mx-3 mb-2" sentence={served.accountNotice} action={action} />;
}

function PanelHeader({ headerProps, title, loading, model, onRename, onChats, onNewChat, onClose }: {
  headerProps: HTMLAttributes<HTMLElement> | undefined; title: string; loading: boolean; model: Model;
  onRename: (() => void) | undefined; onChats: (() => void) | undefined; onNewChat: (() => void) | undefined; onClose: (() => void) | undefined;
}) {
  return <header {...headerProps} className="hub-panel-header"><div className="hub-panel-title"><button type="button" className="hub-chat-title hub-plain" title="Rename chat" onClick={onRename} disabled={!onRename || loading}>{loading ? <Skeleton className="h-4 w-28" /> : <span>{title}</span>}</button></div>
    <div className="hub-header-actions"><button type="button" className="hub-icon" aria-label="History" onClick={onChats} disabled={!onChats}><History aria-hidden /></button><button type="button" className="hub-icon" aria-label="New chat" onClick={() => { if (onNewChat) onNewChat(); else model.newChat(); }} disabled={model.busy}><Plus aria-hidden /></button><button type="button" className="hub-icon" aria-label="Close assistant" onClick={onClose} disabled={!onClose}><X aria-hidden /></button></div>
  </header>;
}

function turnPhase(waiting: boolean, turnState: Served["state"]["turn"]["state"]): AssistantTurnPhase {
  if (waiting) return 'waiting';
  return turnState === 'failed' || turnState === 'unknown' ? 'failed' : 'settled';
}

function settlementKey(served: Served): string | undefined {
  return served.state.messages.findLast(message => message.role === 'assistant' && (served.queue === undefined || message.id.startsWith('assistant-')))?.id;
}

function useAutomaticTitle(served: Served, title: string | undefined, onAutomaticTitle: ((title: string) => void) | undefined): void {
  const firstPrompt = served.state.messages.find(message => message.role === 'operator')?.text;
  const settled = served.state.messages.some(message => message.role === 'assistant') === true;
  useEffect(() => { if (title === 'New chat' && settled && firstPrompt !== undefined) onAutomaticTitle?.(firstPrompt.slice(0, 55)); }, [title, settled, firstPrompt, onAutomaticTitle]);
}

function PanelComposer({ served, model, loading, draft, modelPreference, initialText, onSend, stopTurn, attaches }: {
  served: Served; model: Model; loading: boolean; draft: ComposerDraftPort | undefined; modelPreference: AssistantModelPreferenceView['preference'] | undefined;
  initialText: string; onSend: (value: ComposerValue) => Promise<boolean>; stopTurn: (() => void) | undefined; attaches: boolean;
}) {
  const turn = served.state.turn;
  return <ComposerInput key={model.conversation.id} modelLoading={loading} modelPreference={modelPreference} draft={draft}
    settlementKey={settlementKey(served)}
    autoFocus initialText={initialText} onEdit={value => served.onAction({ type: 'edit', value })} preview={false}
    onSend={onSend}
    onStop={served.state.crossCheck === undefined ? stopTurn : undefined}
    onAttachFile={attaches ? model.attachFile : undefined} disabled={turn.state === 'unknown' || !served.canCompose}
    sendDisabled={model.busy || turn.state === 'waiting'} />;
}

export function AssistantPanel({ conversationPort, onAttachFile, onRegisterSpreadsheet, onOpenSettings,
  onClose, onChats, onNewChat, onRename, title, headerProps, onSendMessage, draft, served, onAutomaticTitle, historyNotice, loading = false, modelPreference, initialText = '', onOpenTarget }: AssistantPorts & {
  historyNotice?: string; loading?: boolean; modelPreference?: AssistantModelPreferenceView['preference'];
  onAutomaticTitle?: (title: string) => void; served: ReturnType<typeof useAssistantController>; conversationPort: AssistantConversationPort; onClose?: () => void; onChats?: () => void;
  onNewChat?: () => void; onRename?: () => void; title?: string; headerProps?: HTMLAttributes<HTMLElement>; onOpenSettings?: (section?: string, target?: string) => void; onSendMessage?: () => void; initialText?: string; draft?: ComposerDraftPort;
  onOpenTarget?: (target: AssistantDataTarget) => void;
}) {
  const model = useAssistantPanel({ conversationPort, served, ports: { onAttachFile, onRegisterSpreadsheet } });
  const conversation = model.conversation;
  const panel = useRef<HTMLElement>(null);
  const wasAtLatest = useRef(true);
  useLayoutEffect(() => { const element = model.transcript.current; if (element && wasAtLatest.current) element.scrollTop = element.scrollHeight; }, [conversation, served.state, model.transcript]);
  useAutomaticTitle(served, title, onAutomaticTitle);
  const turn = served.state.turn;
  const queue = served.queue;
  const activeId = served.state.turnQueue?.activeId;
  const stopTurn = queue === undefined || activeId == null ? undefined : () => { void model.changeQueue(() => queue.stopTurn(activeId)); };
  const waiting = turn.state === 'waiting' || activeId != null;
  const historyFailed = assistantHistoryState(loading, historyNotice) === 'failed';
  const sessions = useMemo(() => new Map(served.state.sessions?.map(view => [view.runId, view])), [served.state.sessions]);
  const phase = turnPhase(waiting, turn.state);
  useEffect(() => { assistantActivity.report(phase); }, [phase]);
  const onSend = async (value: ComposerValue) => { if (model.refuseAttachments(value)) return false; onSendMessage?.(); return await model.send(value) && queue !== undefined && assistantSetupCommand(value.text) === undefined; };
  const onScroll = () => { model.onScroll(); const element = model.transcript.current; if (element) wasAtLatest.current = element.scrollHeight - element.clientHeight - element.scrollTop < 48; };
  return <section ref={panel} id="hub-panel-assistant" className="hub-assistant-panel" role="region" aria-label="Relay assistant" data-source="served" data-turn-active={waiting || undefined}>
    <PanelHeader headerProps={headerProps} title={title ?? conversation.title} loading={loading} model={model} onRename={onRename} onChats={onChats} onNewChat={onNewChat} onClose={onClose} />
    <div className="hub-panel-content">
      <div className="hub-thread-wrap"><div className="hub-transcript" ref={model.transcript} role="log" aria-label="Assistant conversation" onScroll={onScroll}>
        {loading ? <TranscriptSkeleton /> : <TranscriptBody served={served} model={model} panel={panel} sessions={sessions} stopTurn={stopTurn} waiting={waiting} historyNotice={historyNotice} historyFailed={historyFailed} onOpenTarget={onOpenTarget} />}
      </div>{model.showLatest ? <button type="button" className="hub-scroll-bottom" aria-label="Scroll to latest message" onClick={() => { wasAtLatest.current = true; model.latest(); }}><ArrowDown aria-hidden /></button> : null}</div>
      <AccountNotice served={served} loading={loading} onOpenSettings={onOpenSettings} />
      <PanelComposer served={served} model={model} loading={loading} draft={draft} modelPreference={modelPreference} initialText={initialText} onSend={onSend} stopTurn={stopTurn} attaches={onAttachFile !== undefined} />
    </div>
  </section>;
}

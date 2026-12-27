import { assistantHistoryState } from "../assistant/assistant-model.js";
import { AssistantTranscript } from "../assistant/assistant-reply-parts.js";
import { ASSISTANT_UNSAVED_REPLY } from "../assistant/assistant-transcript-model.js";
import type { useAssistantController } from "../assistant/assistant-controller-model.js";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ArrowDown, History, Plus, X } from "lucide-react";
import { AssistantReply, ChatNotice, FileTile, QueueCard } from "./assistant-thread.js";
import { chatNotice, showsAccountNotice, type OpenSettings } from "./assistant-notices-model.js";
import { Button, FailureNotice, Skeleton, Tooltip } from '../../ds/ui.js';
import { READ_ONLY_REASONS } from '../../state/dashboard-access-model.js';
import { createSessionDraft, type ComposerDraftPort, type ComposerSend } from './composer-model.js';
import { ComposerInput, QueuedMessageEditor } from './composer-input.js';
import { useQueueEdit } from './assistant-queue-edit-model.js';
import { useAssistantPanel, type AssistantConversationPort, type AssistantPorts } from './assistant-panel-model.js';
import { assistantActivity, focusAssistant, focusAssistantPanel } from './assistant-launcher-model.js';
import { appSymbolSvg } from './app-logo.js';
import './assistant-panel.css';
import type { AssistantApprovalMode, AssistantDataTarget, AssistantModelPreferenceView, AssistantTurnQueue } from '../../../models/dashboard/assistant.js';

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
    <div className="hub-assistant-line"><div className="hub-message">
      {["mb-2 h-4 w-full", "mb-2 h-4 w-11/12", "h-4 w-2/3"].map(width => <Skeleton key={width} className={width} />)}
    </div></div>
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
type OpenTarget = (target: AssistantDataTarget) => void;

const NO_ITEMS: AssistantTurnQueue['items'] = [];

const replyWaits = ({ turn, turnQueue }: Served['state']) => turn.state === 'waiting' || turnQueue?.activeId != null;

function activityOf(state: Served['state']): 'waiting' | 'failed' | 'settled' {
  if (replyWaits(state)) return 'waiting';
  return state.turn.state === 'failed' || state.turn.state === 'unknown' ? 'failed' : 'settled';
}

function stopReply({ queue, state: { turnQueue } }: Served, model: Model): (() => void) | undefined {
  const activeId = turnQueue?.activeId;
  if (queue === undefined || activeId == null) return undefined;
  return () => { void model.stopTurn(activeId, () => queue.stopTurn(activeId)); };
}

type Messages = Served['state']['messages'];
function justSent(messages: Messages, waiting: boolean): Messages {
  const sent = messages.findLastIndex(message => message.role === 'operator');
  const answered = !waiting && messages.slice(sent + 1).some(({ code, text }) => code === undefined && text !== ASSISTANT_UNSAVED_REPLY);
  return sent < 0 || answered ? [] : messages.slice(sent);
}

function panelView(served: Served, loading: boolean, context: Parameters<typeof chatNotice>[1]) {
  const { state } = served;
  const historyFailed = assistantHistoryState(loading, context.historyNotice) === 'failed';
  const shown = historyFailed ? justSent(state.messages, replyWaits(state)) : state.messages;
  const historyNotice = historyFailed ? undefined : context.historyNotice;
  const notice = loading ? undefined : chatNotice({ ...served, state: { ...state, messages: shown } }, { ...context, historyNotice });
  return { historyFailed, shown: notice?.reply ? shown.slice(0, -1) : shown, notice };
}

function automaticTitle(title: string | undefined, messages: Messages): string | undefined {
  if (title !== 'New chat' || !messages.some(message => message.role === 'assistant')) return undefined;
  return messages.find(message => message.role === 'operator')?.text.slice(0, 55);
}

const sampleNote = ({ readOnlyReason, accountAvailable, accountNotice }: Served, loading: boolean) =>
  !loading && readOnlyReason === READ_ONLY_REASONS.sample && !accountAvailable && <span className="sr-only">{accountNotice}</span>;

function queueCard({ queue, state }: Served, model: Model, { waiting, begin }: ReturnType<typeof useQueueEdit>, panel: RefObject<HTMLElement | null>) {
  if (!queue) return () => null;
  const change = (work: () => Promise<void>) => {
    void model.changeQueue(work).then(changed => {
      if (changed) panel.current?.querySelector<HTMLTextAreaElement>('.hub-composer textarea')?.focus();
    });
  };
  return (approvalMode?: AssistantApprovalMode) => <QueueCard items={waiting} disabled={model.busy} onEdit={item => begin(item, approvalMode)}
    steering={state.turnQueue?.steerId} onSteer={({ messageId }) => change(() => queue.steerQueued(messageId))}
    onRemove={({ messageId }) => change(() => queue.removeQueued(messageId))} />;
}

const waitingReply = ({ stoppingId }: Model, { state: { turnQueue } }: Served) => <AssistantReply>
  <div className="hub-typing" role="status">{stoppingId !== undefined && stoppingId === turnQueue?.activeId ? 'Stopping…' : 'Preparing a reply…'}</div>
</AssistantReply>;

const returnToRun = (onReturn: (() => void) | undefined) => onReturn && <div className="mx-4 mb-2 flex items-center justify-between gap-3">
  <span role="status" className="hub-caption">Your run is kept.</span><Button size="sm" onClick={onReturn}>Back to run</Button>
</div>;

const headerAction = (label: string, glyph: ReactNode, onClick: (() => void) | undefined, disabled = !onClick) =>
  <Tooltip content={label}><button type="button" className="hub-icon" aria-label={label} onClick={onClick} disabled={disabled}>{glyph}</button></Tooltip>;

type AssistantPanelHistory = { loading?: boolean; notice?: string; onRetry?: () => void; modelPreference?: AssistantModelPreferenceView['preference'] };
type AssistantPanelControls = {
  title?: string; onClose?: () => void; onChats?: () => void; onNewChat?: () => void; onRename?: () => void;
  onOpenSettings?: OpenSettings; onOpenTarget?: OpenTarget; onAutomaticTitle?: (title: string) => void;
  onReturnToRun?: () => void; shown?: boolean;
};
const NO_HISTORY: AssistantPanelHistory = {};
const NO_CONTROLS: AssistantPanelControls = {};

export function AssistantPanel({ served, conversationPort, draft, onAttachFile, onRegisterSpreadsheet, onSendMessage, initialText,
  history: { loading: historyLoading, notice: historyNotice, onRetry, modelPreference } = NO_HISTORY,
  controls: { title, onClose, onChats, onNewChat, onRename, onOpenSettings, onOpenTarget, onAutomaticTitle, onReturnToRun, shown } = NO_CONTROLS }: AssistantPorts & {
  served: Served; conversationPort: AssistantConversationPort; draft?: ComposerDraftPort; onSendMessage?: () => void; initialText?: string;
  history?: AssistantPanelHistory; controls?: AssistantPanelControls;
}) {
  const loading = historyLoading === true;
  const [{ local, report }] = useState(() => ({ local: draft ?? createSessionDraft(initialText ?? ''), report: assistantActivity.createReporter() }));
  const port = draft ?? local;
  const model = useAssistantPanel({ conversationPort, draft: port, served, ports: { onAttachFile, onRegisterSpreadsheet }, onOpenTarget });
  const { conversation, transcript, atLatest, busy } = model;
  const { state, queue } = served;
  const { messages, turn, turnQueue } = state;
  const queued = turnQueue?.items ?? NO_ITEMS;
  const panel = useRef<HTMLElement>(null);
  const newTitle = shown === false || loading ? undefined : automaticTitle(title, messages);
  useEffect(() => { if (newTitle !== undefined) onAutomaticTitle?.(newTitle); }, [newTitle, onAutomaticTitle]);
  const waiting = replyWaits(state), phase = activityOf(state);
  const sessions = useMemo(() => new Map(state.sessions?.map(view => [view.runId, view])), [state.sessions]);
  useEffect(() => report(conversationPort, phase), [report, conversationPort, phase]);
  const onSend: ComposerSend = async (value, onReceived) => {
    if (served.readOnlyReason !== undefined || model.refuseAttachments(value)) return 'stopped';
    onSendMessage?.();
    return model.send(value, onReceived);
  };
  const queueEdit = useQueueEdit(queued, {
    save: (messageId, message) => !queue || !turnQueue ? Promise.resolve(false) : model.changeQueue(() => queue.editQueued(messageId, message, turnQueue.revision)),
    send: (value, received) => port.runSend(() => onSend(value, received)),
  });
  const { onOpen } = model;
  const { historyFailed, shown: shownMessages, notice } = panelView(served, loading, { historyNotice, error: model.error, onOpenSettings });
  useLayoutEffect(() => {
    const element = transcript.current;
    if (element && atLatest.current) element.scrollTop = element.scrollHeight;
    const shell = panel.current?.closest<HTMLElement>("#hub-shell-assistant");
    if (shell && document.activeElement === shell) focusAssistantPanel(shell);
  }, [conversation, state, transcript, atLatest, notice?.title, queueEdit.edit, shown]);
  const changedFiles = historyFailed ? [] : conversation.files.filter(file => file.status !== 'Attached');
  const thread = () => <>
    {historyFailed && <ChatUnavailable onRetry={onRetry} />}
    {!historyFailed && messages.length === 0 && queued.length === 0 && <EmptyChat />}
    <AssistantTranscript messages={shownMessages} active={waiting} sessions={sessions} currentOrigin={served.currentOrigin} onOpen={onOpen} />
    {changedFiles.length > 0 && <ul className="hub-files" aria-label="Spreadsheets">
      {changedFiles.map(({ id, name, status }) => <FileTile key={id} name={name} preview={{ detail: `${status} spreadsheet` }} />)}
    </ul>}
    {waiting && waitingReply(model, served)}
  </>;
  const header = () => <header className="hub-panel-header"><div className="hub-panel-title">
    <Tooltip content={title ?? conversation.title} whenCut><button type="button" className="hub-chat-title hub-plain" onClick={onRename} disabled={!onRename || loading}>
      {loading ? <Skeleton className="h-4 w-28" /> : <span>{title ?? conversation.title}</span>}</button></Tooltip></div>
    <div className="hub-header-actions">{headerAction("History", <History aria-hidden />, onChats)}
      {headerAction("New chat", <Plus aria-hidden />, onNewChat, !onNewChat || busy || served.readOnlyReason !== undefined)}
      {headerAction("Close assistant", <X aria-hidden />, onClose)}</div>
  </header>;
  const rows = queueCard(served, model, queueEdit, panel);
  const card = (mode?: AssistantApprovalMode) => <>{rows(mode)}{notice && <ChatNotice notice={notice} />}</>;
  const sendDisabled = !served.canCompose || turn.state === 'waiting' || turn.state === 'unknown';
  const editor = queueEdit.edit && <QueuedMessageEditor key={queueEdit.edit.item.messageId} edit={queueEdit.edit} disabled={busy} sendDisabled={sendDisabled}
    onEdit={queueEdit.change} onSend={queueEdit.submit} onCancel={queueEdit.end}>{card()}</QueuedMessageEditor>;
  const composer = () => <ComposerInput key={conversation.id} autoFocus={queueEdit.returned} onSend={onSend} onAttachFile={onAttachFile && model.attachFile}
    model={{ loading, preference: modelPreference, accountNoticeShown: showsAccountNotice(served),
      choice: modelPreference === undefined || served.models === undefined ? undefined : { models: served.models, choose: served.chooseModel } }}
    draft={{ port, initialText, initialApproval: queueEdit.boxApproval, onEdit: value => served.onAction({ type: 'edit', value }) }}
    disabled={turn.state === 'unknown' || !served.canCompose} submission={{ onStop: stopReply(served, model), sending: busy, sendDisabled: turn.state === 'waiting',
      filesBlocked: served.filesBlocked, unsentFile: model.unsentFile }}>{card}</ComposerInput>;
  return <section ref={panel} id="hub-panel-assistant" className="hub-assistant-panel" role="region" aria-label="Relay assistant" data-source="served" data-turn-active={waiting || undefined}>
    {header()}
    <div className="hub-panel-content">
      <div className="hub-thread-wrap"><div className="hub-transcript" ref={model.attachTranscript} role="log" aria-label="Assistant conversation" onScroll={model.onScroll}>
        {loading ? <TranscriptSkeleton /> : thread()}
      </div>{model.showLatest && <Tooltip content="Scroll to latest message">
        <button type="button" className="hub-scroll-bottom" aria-label="Scroll to latest message" onClick={model.latest}><ArrowDown aria-hidden /></button></Tooltip>}</div>
      {sampleNote(served, loading)}
      {returnToRun(onReturnToRun)}
      {editor ?? composer()}
    </div>
  </section>;
}

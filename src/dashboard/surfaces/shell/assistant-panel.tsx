import { assistantHistoryState, assistantSetupCommand } from "../assistant/assistant-model.js";
import { AssistantReplyParts, AssistantTranscript } from "../assistant/assistant-reply-parts.js";
import type { useAssistantController } from "../assistant/assistant-controller-model.js";
import { useEffect, useLayoutEffect, useMemo, useRef, type ComponentProps, type HTMLAttributes, type ReactNode, type RefObject } from 'react';
import { ArrowDown, History, Paperclip, Plus, X } from "lucide-react";
import { AssistantReply, CenteredNotice, ChatNotice, QueueCard } from "./assistant-thread.js";
import { chatNotice, showsAccountNotice, type OpenSettings } from "./assistant-notices-model.js";
import { Button, Skeleton } from '../../ds/ui.js';
import { READ_ONLY_REASONS } from '../../state/dashboard-access-model.js';
import type { ComposerDraftPort, ComposerValue } from './composer-model.js';
import { ComposerInput, QueuedMessageEditor } from './composer-input.js';
import { useQueueEdit } from './assistant-queue-edit-model.js';
import { useAssistantPanel, type AssistantConversationPort, type AssistantFile, type AssistantPorts } from './assistant-panel-model.js';
import { assistantActivity, focusAssistantPanel } from './assistant-launcher-model.js';
import { appSymbolSvg } from './app-logo.js';
import './assistant-panel.css';
import type { AssistantApprovalMode, AssistantDataTarget, AssistantModelPreferenceView, AssistantTurnQueue } from '../../../models/dashboard/assistant.js';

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
type Served = ReturnType<typeof useAssistantController>;
type Model = ReturnType<typeof useAssistantPanel>;
type OpenTarget = (target: AssistantDataTarget) => void;

const NO_ITEMS: AssistantTurnQueue['items'] = [];

function queueCard({ queue }: Served, model: Model, { waiting, begin }: ReturnType<typeof useQueueEdit>, panel: RefObject<HTMLElement | null>) {
  return (approvalMode?: AssistantApprovalMode) => queue && <QueueCard items={waiting} disabled={model.busy} onEdit={item => begin(item, approvalMode)} onRemove={({ messageId }) => {
    void model.changeQueue(() => queue.removeQueued(messageId)).then(removed => {
      if (removed) panel.current?.querySelector<HTMLTextAreaElement>('.hub-composer textarea')?.focus();
    });
  }} />;
}

const returnToRun = (onReturn: (() => void) | undefined) => onReturn && <div className="mx-4 mb-2 flex items-center justify-between gap-3">
  <span role="status" className="hub-caption">Your run is kept.</span><Button size="sm" onClick={onReturn}>Back to run</Button>
</div>;

const headerAction = (label: string, glyph: ReactNode, onClick: (() => void) | undefined, disabled = !onClick) =>
  <button type="button" className="hub-icon" aria-label={label} onClick={onClick} disabled={disabled}>{glyph}</button>;

type AssistantPanelHistory = { loading?: boolean; notice?: string; retry?: () => void; modelPreference?: AssistantModelPreferenceView['preference'] };
type AssistantPanelControls = {
  title?: string; headerProps?: HTMLAttributes<HTMLElement>; onClose?: () => void; onChats?: () => void; onNewChat?: () => void; onRename?: () => void;
  onOpenSettings?: OpenSettings; onOpenTarget?: OpenTarget; onAutomaticTitle?: (title: string) => void;
  onReturnToRun?: () => void; shown?: boolean;
};
const NO_HISTORY: AssistantPanelHistory = {};
const NO_CONTROLS: AssistantPanelControls = {};

export function AssistantPanel({ served, conversationPort, draft, onAttachFile, onRegisterSpreadsheet, onSendMessage, initialText,
  history: { loading: historyLoading, notice: historyNotice, retry: onRetryHistory, modelPreference } = NO_HISTORY,
  controls: { title, headerProps, onClose, onChats, onNewChat, onRename, onOpenSettings, onOpenTarget, onAutomaticTitle, onReturnToRun, shown } = NO_CONTROLS }: AssistantPorts & {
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
  const queueEdit = useQueueEdit(conversation.id, turnQueue?.items ?? NO_ITEMS, {
    save: (messageId, message) => queue === undefined ? Promise.resolve(false) : model.changeQueue(() => queue.editQueued(messageId, message)), send: onSend });
  const onScroll = () => {
    model.onScroll();
    const element = transcript.current;
    if (element) wasAtLatest.current = element.scrollHeight - element.clientHeight - element.scrollTop < 48;
  };
  const onOpen: OpenTarget = target => onOpenTarget?.(target);
  const onStop: ComponentProps<typeof AssistantReplyParts>["onStop"] = stop => { void served.stop(stop); };
  const progress = () => {
    if (crossCheck) return <AssistantReplyParts parts={[]} crossCheck={{ ...crossCheck, onStop: crossCheck.messageId === activeId ? stopTurn : undefined }} onOpen={onOpen} onStop={onStop} />;
    return waiting && <AssistantReply><div className="hub-typing" role="status">Preparing a reply…</div></AssistantReply>;
  };
  const bare = messages.length === 0 && !turnQueue?.items.length;
  const historyFailed = bare && assistantHistoryState(loading, historyNotice) === 'failed';
  const notice = loading || historyFailed && !showsAccountNotice(served) ? undefined : chatNotice(served, { historyNotice, error: model.error, onOpenSettings, onRetryHistory });
  useLayoutEffect(() => {
    const element = transcript.current;
    if (element && wasAtLatest.current) element.scrollTop = element.scrollHeight;
    const shell = panel.current?.closest<HTMLElement>("#hub-shell-assistant");
    if (shell && document.activeElement === shell) focusAssistantPanel(shell);
  }, [conversation, state, transcript, notice?.title, queueEdit.edit, shown]);
  const thread = () => <>
    {historyFailed ? <CenteredNotice title="Could not load chat history" action={onRetryHistory && { label: 'Retry', onClick: onRetryHistory }} /> : bare && <EmptyChat />}
    <AssistantTranscript messages={messages} active={waiting || crossCheck !== undefined} sessions={sessions} currentOrigin={served.currentOrigin} onOpen={onOpen} onStop={onStop} />
    {conversation.files.filter(file => file.status !== 'Attached').map(file => <AssistantFileChip key={file.id} file={file} />)}
    {progress()}
  </>;
  const header = () => <header {...headerProps} className="hub-panel-header"><div className="hub-panel-title">
    <button type="button" className="hub-chat-title hub-plain" title="Rename chat" onClick={onRename} disabled={!onRename || loading}>
      {loading ? <Skeleton className="h-4 w-28" /> : <span>{title ?? conversation.title}</span>}</button></div>
    <div className="hub-header-actions">{headerAction("History", <History aria-hidden />, onChats)}
      {headerAction("New chat", <Plus aria-hidden />, () => { if (onNewChat) onNewChat(); else model.newChat(); }, busy || served.readOnlyReason !== undefined)}
      {headerAction("Close assistant", <X aria-hidden />, onClose)}</div>
  </header>;
  const card = queueCard(served, model, queueEdit, panel);
  const editor = queueEdit.edit && <QueuedMessageEditor key={queueEdit.edit.item.messageId} edit={queueEdit.edit} disabled={busy}
    onEdit={queueEdit.change} onSend={queueEdit.submit} onCancel={queueEdit.end}>{card()}</QueuedMessageEditor>;
  const composer = () => <ComposerInput key={conversation.id} preview={false} autoFocus={queueEdit.returned} onSend={onSend} onAttachFile={onAttachFile && model.attachFile}
    model={{ loading, preference: modelPreference, accountNoticeShown: showsAccountNotice(served) }} draft={{ port: draft, initialText, initialApproval: queueEdit.boxApproval, onEdit: value => served.onAction({ type: 'edit', value }) }}
    disabled={turn.state === 'unknown' || !served.canCompose} submission={{ onStop: crossCheck === undefined ? stopTurn : undefined, sending: busy, sendDisabled: turn.state === 'waiting', awaitsReply,
      settlementKey: messages.findLast(message => message.role === 'assistant' && (queue === undefined || message.id.startsWith('assistant-')))?.id }}>{card}</ComposerInput>;
  return <section ref={panel} id="hub-panel-assistant" className="hub-assistant-panel" role="region" aria-label="Relay assistant" data-source="served" data-turn-active={waiting || undefined}>
    {header()}
    <div className="hub-panel-content">
      <div className="hub-thread-wrap"><div className="hub-transcript" ref={transcript} role="log" aria-label="Assistant conversation" onScroll={onScroll}>
        {loading ? <TranscriptSkeleton /> : thread()}
      </div>{model.showLatest ? <button type="button" className="hub-scroll-bottom" aria-label="Scroll to latest message" onClick={() => { wasAtLatest.current = true; model.latest(); }}><ArrowDown aria-hidden /></button> : null}</div>
      {!loading && served.readOnlyReason === READ_ONLY_REASONS.sample && !served.accountAvailable && <span className="sr-only">{served.accountNotice}</span>}
      {returnToRun(onReturnToRun)}
      {notice && <ChatNotice notice={notice} />}
      {editor ?? composer()}
    </div>
  </section>;
}

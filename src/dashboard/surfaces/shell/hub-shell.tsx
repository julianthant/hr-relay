import type { DashboardCommandBinding } from '../../app/dashboard-app-model.js';
import { Suspense, useContext, useEffect, useLayoutEffect, useState } from "react";
import { ChatHistory, EditChatDialog } from "./hub-chat-history.js";
import { assistantOpen, focusAssistantLauncher, useAssistantOpen, createAssistantPanelFocus } from "./assistant-launcher-model.js";
import type { HubChatsPort } from "./hub-shell-model.js";
import { useChatEditing, useHistoryList, useShellAssistant, useShellChats, useShellHistory, useShellPanel, type HubRunAside, type ShellHistory } from "./hub-shell-body-model.js";
import "./hub-shell.css";
import { useDashboardClient } from '../../state/client-context-model.js';
import { FirstScreenRevealedContext, STARTUP_READ_DEADLINE_MS } from '../../app/startup/first-screen.js';
import { CodeLoading } from '../../lib/code-loading.js';
import { preloadable } from '../../lib/preloadable.js';
import { PanelBoundary } from '../shared/panel-boundary.js';
import type { AssistantDataTarget } from '../../../models/dashboard/assistant.js';
import type { AssistantView } from '../assistant/assistant-origin-model.js';

const EMPTY_CHAT = { id: 'empty-chat', title: 'New chat', minutes: 0, group: 'Today' } as const;
export type HubShellProps = {
  authority?: unknown; subjectRef?: string; runLabel?: string; view?: AssistantView; onOpenSettings?: (section?: string, target?: string) => void; onOpenTarget?: (target: AssistantDataTarget) => void;
  runAside?: HubRunAside; settingsOpen: boolean; chatsPort?: HubChatsPort; commands?: DashboardCommandBinding;
};

export function HubShell(props: HubShellProps) {
  const client = useDashboardClient();
  const [focus] = useState(() => {
    assistantOpen.init(false);
    return createAssistantPanelFocus();
  });
  const revealed = useContext(FirstScreenRevealedContext);
  useEffect(() => { assistantPanel.preload().catch((error: unknown) => { window.reportError(error); }); }, []);
  const opened = useAssistantOpen();
  useLayoutEffect(() => focus.connect(opened, revealed), [focus, opened, revealed]);
  const canRead = opened && revealed;
  const [everOpened, setEverOpened] = useState(canRead);
  if (canRead && !everOpened) setEverOpened(true);
  const [history, listed] = useShellHistory(client, props.authority, props.commands?.authority.dayState.rows);
  return <HubShellBody key={history.session ?? (history.pending ? 'loading' : 'session')} shell={props} history={history} everOpened={everOpened} listed={listed} restoreFocus={focus.restore} />;
}
const assistantPanel = preloadable(() => import("./assistant-panel.js").then(module => module.AssistantPanel));
const AssistantPanel = assistantPanel.Component;

function assistantHidden(settingsOpen: boolean, opened: boolean, runAside: HubRunAside | undefined): boolean {
  return settingsOpen || !opened || (runAside !== undefined && !runAside.active);
}

function returnToRunOf(runAside: HubRunAside | undefined): (() => void) | undefined {
  return runAside?.active ? runAside.resume : undefined;
}

function currentChatOf(model: ReturnType<typeof useShellChats>[0]) {
  return model.chats.find(chat => chat.id === model.currentId) ?? (model.chats.length === 0 ? EMPTY_CHAT : undefined);
}

function historyPendingOf({ readOnlyReason, pending, blocked, store }: ShellHistory): boolean {
  return readOnlyReason !== undefined || pending || blocked || store === undefined;
}

function editSurfaceOf(hidden: boolean, writable: boolean, list: boolean, tab: string): string | undefined {
  if (hidden || !writable) return undefined;
  return list ? tab : "panel";
}

function closeHubPanel(runAside: HubRunAside | undefined, leave: () => void): void {
  leave();
  if (runAside?.active) {
    runAside.resume();
    return;
  }
  assistantOpen.set(false);
  focusAssistantLauncher();
}

function HubShellBody({ shell, history, everOpened, listed, restoreFocus }: {
  shell: HubShellProps; history: ShellHistory; everOpened: boolean; listed: Parameters<typeof useHistoryList>[0]; restoreFocus: () => void;
}) {
  const { onOpenSettings, onOpenTarget, runAside, settingsOpen } = shell;
  const [opened, panel] = useShellPanel(settingsOpen, runAside);
  const [list, setList, listHeading, back, filter] = useHistoryList(listed);
  const [model, assistant] = useShellChats(shell.chatsPort, history.store);
  const hidden = assistantHidden(settingsOpen, opened, runAside);
  const conversationOpen = !hidden && !list;
  const afterCommit = () => {
    if (hidden) model.dropSelection();
    restoreFocus();
  };
  const controller = useShellAssistant(shell, history, { readModels: everOpened, panelOpen: !hidden, conversationOpen },
    [panel, model.currentId, list, afterCommit]);
  const writable = history.readOnlyReason === undefined;
  const [editor, edit, announcement, setAnnouncement] = useChatEditing(model, editSurfaceOf(hidden, writable, list, filter[0]));
  const historyPending = historyPendingOf(history);
  const served = historyPending ? { ...controller, canCompose: false } : controller;
  const current = currentChatOf(model);
  const currentSession = current ? assistant.session(current.id, current.title) : undefined;
  const leave = () => {
    model.dropSelection();
    setList(false);
  };
  const backToChat = () => {
    model.dropSelection();
    back();
  };
  const retryChats = () => {
    listed[1](true);
    listHeading.current?.focus();
    history.retry();
  };
  const closePanel = () => closeHubPanel(runAside, leave);
  const newChat = () => {
    if (!writable) return;
    void model.create();
    leave();
  };
  const onSaved = (id: string, renamed: boolean) => {
    if (renamed) assistant.session(id).rename(editor[2]);
    else { served.forgetSession(id); assistant.forgetSession(id); }
    setAnnouncement(renamed ? "Chat renamed." : "Chat deleted.");
  };
  return <>
      <section ref={panel} id="hub-shell-assistant" className="hub-slot" tabIndex={-1} aria-label={list ? "Relay assistant" : "Assistant panel"} data-source={model.source} hidden={hidden} inert={hidden} aria-hidden={hidden} onKeyDown={event => {
        if (event.key === "Escape" && !event.defaultPrevented && !editor[0]) {
          event.preventDefault();
          if (list) backToChat(); else closePanel();
        }
      }}>
        {list ? <ChatHistory heading={listHeading} filter={filter} model={model} edit={edit} onBack={backToChat} onNewChat={newChat} onClose={closePanel} onLeave={leave}
          reads={{ failed: history.failed, onRetry: retryChats }}
          onOpenTarget={onOpenTarget} /> : null}
        <div className="hub-assistant-slot" data-hub-assistant-slot="" hidden={list} inert={list}>
          {current && currentSession && <PanelBoundary resetKey={current.id} sentence="Could not open the assistant">
            <Suspense fallback={<CodeLoading deadlineMs={STARTUP_READ_DEADLINE_MS} />}>
            <AssistantPanel key={current.id} served={served} conversationPort={currentSession.conversationPort} draft={currentSession.draft} {...assistant.ports(current.id)}
              history={{ loading: history.pending, notice: history.notice || model.error, onRetry: history.retry, modelPreference: history.preference }}
              controls={{ title: current.title, shown: conversationOpen, onOpenSettings, onOpenTarget,
                onReturnToRun: returnToRunOf(runAside), onClose: closePanel, onChats: () => { setList(true); }, onNewChat: newChat,
                onRename: historyPending || current === EMPTY_CHAT ? undefined : () => edit("rename", current),
                onAutomaticTitle: title => { if (writable) currentSession.autoTitle(title); } }} /></Suspense></PanelBoundary>}
        </div>
      </section>
    <span role="status" className="sr-only">{announcement}</span>
    <EditChatDialog heading={listHeading} editor={editor} model={model} onSaved={onSaved} />
  </>;
}

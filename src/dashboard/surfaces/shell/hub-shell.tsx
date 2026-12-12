import type { DashboardCommandBinding } from '../../app/dashboard-app-model.js';
import { Suspense, useContext, useEffect, useLayoutEffect, useState } from "react";
import { ChatHistory, EditChatDialog, HistoryHeader, LogoutDialog } from "./hub-chat-history.js";
import { assistantOpen, focusAssistantLauncher, useAssistantOpen } from "./assistant-launcher-model.js";
import { useHubPanelPosition, useLogsTop, type HubChatsPort } from "./hub-shell-model.js";
import { useAssistantShortcut, useChatEditing, useHistoryList, useShellAssistant, useShellChats, type Editing, type HistorySession } from "./hub-shell-body-model.js";
import "./hub-shell.css";
import { useDashboardClient } from '../../state/client-context.js';
import { FirstScreenRevealedContext, STARTUP_READ_DEADLINE_MS } from '../../app/startup/first-screen.js';
import { CodeLoading, preloadable } from '../../lib/preloadable.js';
import { PanelBoundary } from '../shared/panel-boundary.js';
import { useAssistantHistory } from '../assistant/assistant-history-model.js';
import type { AssistantDataTarget } from '../../../models/dashboard/assistant.js';

const EMPTY_CHAT = { id: 'empty-chat', title: 'New chat', minutes: 0, group: 'Today' } as const;
export type HubShellProps = { authority?: unknown; subjectRef?: string; onOpenSettings?: (section?: string, target?: string) => void; onOpenTarget?: (target: AssistantDataTarget) => void; settingsOpen: boolean; onLogout: () => void; logoutOpen: boolean; onLogoutOpenChange: (open: boolean) => void; chatsPort?: HubChatsPort; commands?: DashboardCommandBinding };

export function HubShell(props: HubShellProps) {
  const client = useDashboardClient();
  useState(() => { assistantOpen.init(false); });
  const revealed = useContext(FirstScreenRevealedContext);
  useLayoutEffect(() => { if (!revealed) assistantOpen.set(false); }, [revealed]);
  useEffect(() => { assistantPanel.preload().catch((error: unknown) => { window.reportError(error); }); }, []);
  const opened = useAssistantOpen();
  const canRead = opened && revealed;
  const [everOpened, setEverOpened] = useState(canRead);
  if (canRead && !everOpened) setEverOpened(true);
  const history = useAssistantHistory(client, true, props.authority);
  const session: HistorySession = { history: history.store, preferenceChanged: history.preferenceChanged, assistantOpened: everOpened, modelPreference: history.preference,
    historyPending: history.pending || history.blocked || history.store === undefined, historyLoading: history.pending, historyNotice: history.notice };
  return <HubShellBody key={history.store?.profileId ?? (history.pending ? 'loading' : 'session')} shell={props} session={session} />;
}
const assistantPanel = preloadable(() => import("./assistant-panel.js").then(module => module.AssistantPanel));
const AssistantPanel = assistantPanel.Component;

function HubShellBody({ shell, session }: { shell: HubShellProps; session: HistorySession }) {
  const { onOpenSettings, onOpenTarget, settingsOpen } = shell;
  const panelPosition = useHubPanelPosition(4);
  const opened = useAssistantOpen();
  useLogsTop(opened && !settingsOpen);
  useAssistantShortcut(settingsOpen, panelPosition);
  const historyList = useHistoryList();
  const { list, setList } = historyList;
  const { model, assistant } = useShellChats(shell.chatsPort, session.history);
  const editor = useChatEditing(model);
  const served = useShellAssistant({ shell, session, model, client: assistant.client, panel: panelPosition.element, list });
  const current = model.chats.find(chat => chat.id === model.currentId) ?? (model.chats.length === 0 ? EMPTY_CHAT : undefined);
  const currentSession = current ? assistant.session(current.id, current.title) : undefined;
  const closePanel = () => { setList(false); assistantOpen.set(false); panelPosition.reset(); focusAssistantLauncher(); };
  const newChat = () => { void model.create(); setList(false); };
  const hidden = settingsOpen || !opened;
  const onSaved = (kind: Editing["kind"], id: string) => {
    if (kind === "rename") { assistant.session(id).rename(editor.title); editor.setAnnouncement("Chat renamed."); }
    else { served.forgetSession(id); assistant.forgetSession(id); editor.setAnnouncement("Chat deleted."); }
  };
  return <>
      <section ref={panelPosition.element} id="hub-shell-assistant" className="hub-slot" aria-label={list ? "Relay assistant" : "Assistant panel"} data-source={model.source} hidden={hidden} inert={hidden} aria-hidden={hidden} onKeyDown={event => {
        if (event.key === "Escape" && !event.defaultPrevented && !editor.editing) { event.preventDefault(); if (list) { historyList.leavingToTrigger.current = true; setList(false); } else { assistantOpen.set(false); panelPosition.reset(); focusAssistantLauncher(); } }
      }}>
        {list && <HistoryHeader historyList={historyList} onNewChat={newChat} onClose={closePanel} />}
        {list ? <ChatHistory historyList={historyList} model={model} edit={editor.edit} onPick={id => { void model.select(id); setList(false); }} onOpenTarget={onOpenTarget} /> : null}
        <div className="hub-assistant-slot" data-hub-assistant-slot="" hidden={list} inert={list}>
          {current && currentSession && <PanelBoundary resetKey={current.id} sentence="Couldn't open the assistant."><Suspense fallback={<CodeLoading deadlineMs={STARTUP_READ_DEADLINE_MS} />}><AssistantPanel key={current.id} loading={session.historyLoading} historyNotice={session.historyNotice || model.error} modelPreference={session.modelPreference} served={served} onAutomaticTitle={title => currentSession.autoTitle(title)} conversationPort={currentSession.conversationPort} draft={currentSession.draft} {...assistant.ports(current.id)} title={current.title} onOpenSettings={onOpenSettings} onOpenTarget={onOpenTarget}
            onClose={closePanel} onChats={() => { setList(true); }} onNewChat={newChat} onRename={session.historyPending ? undefined : () => editor.edit("rename", current.id)} ></AssistantPanel></Suspense></PanelBoundary>}
        </div>
      </section>
    <span role="status" className="sr-only">{editor.announcement}</span>
    <LogoutDialog open={shell.logoutOpen} onOpenChange={shell.onLogoutOpenChange} onLogout={shell.onLogout} />
    <EditChatDialog editor={editor} model={model} onSaved={onSaved} />
  </>;
}

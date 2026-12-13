import type { DashboardCommandBinding } from '../../app/dashboard-app-model.js';
import { Suspense, useContext, useEffect, useLayoutEffect, useState } from "react";
import { Button, Dialog, DialogContent, DialogFooter } from "../../ds/ui.js";
import { ChatHistory, EditChatDialog } from "./hub-chat-history.js";
import { assistantOpen, focusAssistantLauncher, useAssistantOpen } from "./assistant-launcher-model.js";
import type { HubChatsPort } from "./hub-shell-model.js";
import { useChatEditing, useHistoryList, useShellAssistant, useShellChats, useShellPanel, type ShellHistory } from "./hub-shell-body-model.js";
import "./hub-shell.css";
import { useDashboardClient } from '../../state/client-context-model.js';
import { FirstScreenRevealedContext, STARTUP_READ_DEADLINE_MS } from '../../app/startup/first-screen.js';
import { CodeLoading } from '../../lib/code-loading.js';
import { preloadable } from '../../lib/preloadable.js';
import { PanelBoundary } from '../shared/panel-boundary.js';
import { useAssistantHistory } from '../assistant/assistant-history-model.js';
import type { AssistantDataTarget } from '../../../models/dashboard/assistant.js';

const EMPTY_CHAT = { id: 'empty-chat', title: 'New chat', minutes: 0, group: 'Today' } as const;
export type HubShellProps = {
  authority?: unknown; subjectRef?: string; onOpenSettings?: (section?: string, target?: string) => void; onOpenTarget?: (target: AssistantDataTarget) => void;
  settingsOpen: boolean; onLogout: () => void; logoutOpen: boolean; onLogoutOpenChange: (open: boolean) => void; chatsPort?: HubChatsPort; commands?: DashboardCommandBinding;
};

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
  return <HubShellBody key={history.store?.profileId ?? (history.pending ? 'loading' : 'session')} shell={props} history={history} everOpened={everOpened} />;
}
const assistantPanel = preloadable(() => import("./assistant-panel.js").then(module => module.AssistantPanel));
const AssistantPanel = assistantPanel.Component;

function logoutDialog(open: boolean, onOpenChange: (open: boolean) => void, onLogout: () => void) {
  const restoreFocus = (event: Event) => {
    event.preventDefault();
    document.querySelector<HTMLButtonElement>(".hub-logout")?.focus();
  };
  const logout = () => {
    onOpenChange(false);
    onLogout();
  };
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent size="sm" title="Log out?" description="End your current Relay session?" onCloseAutoFocus={restoreFocus}>
      <DialogFooter><Button variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" onClick={logout}>Log out</Button></DialogFooter>
    </DialogContent>
  </Dialog>;
}

function HubShellBody({ shell, history, everOpened }: { shell: HubShellProps; history: ShellHistory; everOpened: boolean }) {
  const { onOpenSettings, onOpenTarget, settingsOpen } = shell;
  const [opened, panel, resetPosition] = useShellPanel(settingsOpen);
  const [list, setList, listHeading, back, filter] = useHistoryList();
  const [model, assistant] = useShellChats(shell.chatsPort, history.store);
  const [editor, edit, announcement, setAnnouncement] = useChatEditing(model);
  const controller = useShellAssistant(shell, history, everOpened, [panel, model.currentId, list]);
  const historyPending = history.pending || history.blocked || history.store === undefined;
  const served = historyPending ? { ...controller, canCompose: false } : controller;
  const current = model.chats.find(chat => chat.id === model.currentId) ?? (model.chats.length === 0 ? EMPTY_CHAT : undefined);
  const currentSession = current ? assistant.session(current.id, current.title) : undefined;
  const leave = () => setList(false);
  const closePanel = () => {
    leave();
    assistantOpen.set(false);
    resetPosition();
    focusAssistantLauncher();
  };
  const newChat = () => {
    void model.create();
    leave();
  };
  const hidden = settingsOpen || !opened;
  const onSaved = (id: string, renamed: boolean) => {
    if (renamed) assistant.session(id).rename(editor[2]);
    else { served.forgetSession(id); assistant.forgetSession(id); }
    setAnnouncement(renamed ? "Chat renamed." : "Chat deleted.");
  };
  return <>
      <section ref={panel} id="hub-shell-assistant" className="hub-slot" aria-label={list ? "Relay assistant" : "Assistant panel"} data-source={model.source} hidden={hidden} inert={hidden} aria-hidden={hidden} onKeyDown={event => {
        if (event.key === "Escape" && !event.defaultPrevented && !editor[0]) {
          event.preventDefault();
          if (list) back(); else closePanel();
        }
      }}>
        {list ? <ChatHistory heading={listHeading} filter={filter} model={model} edit={edit} onBack={back} onNewChat={newChat} onClose={closePanel} onLeave={leave}
          onOpenTarget={onOpenTarget} /> : null}
        <div className="hub-assistant-slot" data-hub-assistant-slot="" hidden={list} inert={list}>
          {current && currentSession && <PanelBoundary resetKey={current.id} sentence="Couldn't open the assistant.">
            <Suspense fallback={<CodeLoading deadlineMs={STARTUP_READ_DEADLINE_MS} />}>
            <AssistantPanel key={current.id} loading={history.pending} historyNotice={history.notice || model.error} modelPreference={history.preference} served={served}
            onAutomaticTitle={title => currentSession.autoTitle(title)} conversationPort={currentSession.conversationPort} draft={currentSession.draft}
            {...assistant.ports(current.id)} title={current.title} onOpenSettings={onOpenSettings} onOpenTarget={onOpenTarget}
            onClose={closePanel} onChats={() => { setList(true); }} onNewChat={newChat} onRename={historyPending ? undefined : () => edit("rename", current.id)} ></AssistantPanel></Suspense></PanelBoundary>}
        </div>
      </section>
    <span role="status" className="sr-only">{announcement}</span>
    {logoutDialog(shell.logoutOpen, shell.onLogoutOpenChange, shell.onLogout)}
    <EditChatDialog editor={editor} model={model} onSaved={onSaved} />
  </>;
}

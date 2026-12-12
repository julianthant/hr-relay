import type { DashboardCommandBinding } from '../../app/dashboard-app-model.js';
import { useAssistantController } from "../assistant/assistant-controller-model.js";
import { Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useToasts } from "../../ds/ui.js";
import { ChatHistory, EditChatDialog, HistoryHeader, LogoutDialog } from "./hub-chat-history.js";
import { publishAssistantModelChoice } from "./assistant-approval-model.js";
import { assistantOpen, focusAssistantLauncher, useAssistantOpen } from "./assistant-launcher-model.js";
import { createLocalHubChatsPort, useHubChats, useHubPanelPosition, useLogsTop, type HubChatsPort } from "./hub-shell-model.js";
import { useHubAssistant } from "./hub-assistant-model.js";
import "./hub-shell.css";
import { useDashboardClient } from '../../state/client-context.js';
import { FirstScreenRevealedContext, STARTUP_READ_DEADLINE_MS } from '../../app/startup/first-screen.js';
import { CodeLoading, preloadable } from '../../lib/preloadable.js';
import { PanelBoundary } from '../shared/panel-boundary.js';
import { useAssistantHistory, type AssistantHistory } from '../assistant/assistant-history-model.js';
import type { AssistantDataTarget, AssistantModelPreferenceView } from '../../../models/dashboard/assistant.js';
import { shortcutActionForEvent, useShortcutPreferences } from '../settings/navigation/keyboard-preferences-model.js';

const EMPTY_CHAT = { id: 'empty-chat', title: 'New chat', minutes: 0, group: 'Today' } as const;
export type HubShellProps = { authority?: unknown; subjectRef?: string; onOpenSettings?: (section?: string, target?: string) => void; onOpenTarget?: (target: AssistantDataTarget) => void; settingsOpen: boolean; onLogout: () => void; logoutOpen: boolean; onLogoutOpenChange: (open: boolean) => void; chatsPort?: HubChatsPort; commands?: DashboardCommandBinding };
type HistorySession = Readonly<{ assistantOpened: boolean; history?: AssistantHistory; historyPending: boolean; historyLoading: boolean; historyNotice: string; modelPreference?: AssistantModelPreferenceView['preference']; preferenceChanged?: (view: AssistantModelPreferenceView) => void }>;
export type ChatModel = ReturnType<typeof useHubChats>;
export type Editing = { kind: "rename" | "delete"; id: string };
export type ChatEditing = ReturnType<typeof useChatEditing>;
export type HistoryList = ReturnType<typeof useHistoryList>;
type Served = ReturnType<typeof useAssistantController>;
type PanelRef = ReturnType<typeof useHubPanelPosition>["element"];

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

function keepsNativeKey(event: KeyboardEvent): boolean {
  const target = event.target;
  return target instanceof HTMLElement
    && !event.metaKey && !event.ctrlKey && !event.altKey
    && target.closest('input, textarea, select, button, [contenteditable]:not([contenteditable="false"])') !== null;
}

function useAssistantShortcut(settingsOpen: boolean, panelPosition: ReturnType<typeof useHubPanelPosition>): void {
  const revealed = useContext(FirstScreenRevealedContext);
  const preferences = useShortcutPreferences();
  useEffect(() => {
    const toggle = (event: KeyboardEvent) => {
      if (!revealed || settingsOpen || event.defaultPrevented || event.isComposing || event.repeat || keepsNativeKey(event)) return;
      if (shortcutActionForEvent(event, preferences) !== "assistant") return;
      event.preventDefault(); panelPosition.reset(); assistantOpen.toggle();
    };
    document.addEventListener("keydown", toggle);
    return () => document.removeEventListener("keydown", toggle);
  }, [settingsOpen, panelPosition, revealed, preferences]);
}

function useHistoryList() {
  const [list, setList] = useState(false);
  const listHeading = useRef<HTMLDivElement>(null);
  const leavingToTrigger = useRef(false);
  useLayoutEffect(() => {
    if (list) listHeading.current?.focus();
    else if (leavingToTrigger.current) document.querySelector<HTMLElement>('#hub-shell-assistant .hub-panel-header [aria-label="History"]')?.focus();
    leavingToTrigger.current = false;
  }, [list]);
  const [tab, setTab] = useState<"chats" | "activity">("chats");
  const [query, setQuery] = useState("");
  return { list, setList, listHeading, leavingToTrigger, tab, setTab, query, setQuery };
}

function useShellChats(chatsPort: HubChatsPort | undefined, history: AssistantHistory | undefined) {
  const localChats = useMemo(() => history?.chats ?? createLocalHubChatsPort(), [history]);
  const model = useHubChats(chatsPort ?? localChats);
  const assistant = useHubAssistant((id, title) => { if (model.chats.some(chat => chat.id === id)) void model.rename(id, title); }, history);
  return { model, assistant };
}

function useChatEditing(model: ChatModel) {
  const [editing, setEditing] = useState<Editing>();
  const [title, setTitle] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const [saving, setSaving] = useState(false);
  const returnFocus = useRef<HTMLElement | null>(null);
  const edit = (kind: "rename" | "delete", id: string) => {
    const chat = model.chats.find(chat => chat.id === id);
    if (!chat) throw new Error("HUB_CHAT_UNAVAILABLE");
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTitle(chat.title); setEditing({ kind, id });
  };
  return { editing, setEditing, title, setTitle, announcement, setAnnouncement, saving, setSaving, returnFocus, edit };
}

type ComposerFocusInput = Readonly<{ panel: PanelRef; onOpenTarget: HubShellProps["onOpenTarget"]; conversationId: string; list: boolean }>;

function watchTakeover(element: HTMLElement, onSettings: () => void): AbortController {
  const watch = new window.AbortController();
  document.addEventListener("pointerdown", () => watch.abort(), { capture: true, signal: watch.signal });
  document.addEventListener("focusin", event => {
    const next = event.target;
    if (!(next instanceof HTMLElement) || element.contains(next)) return;
    watch.abort();
    if (next.classList.contains("settings-takeover")) onSettings();
  }, { signal: watch.signal });
  return watch;
}

function useComposerFocus({ panel, onOpenTarget, conversationId, list }: ComposerFocusInput) {
  const navigation = useRef({ onOpenTarget, conversationId, list });
  navigation.current = { onOpenTarget, conversationId, list };
  const focusComposer = useRef<string | undefined>(undefined);
  const takeoverFocus = useRef<AbortController | undefined>(undefined);
  const restoreComposer = useCallback((id: string) => {
    const element = panel.current, owner = navigation.current;
    if (!assistantOpen.get() || element === null || element.hidden || owner.list || owner.conversationId !== id) return;
    element.querySelector<HTMLTextAreaElement>('textarea[name="message"]')?.focus({ preventScroll: true });
  }, [panel]);
  useEffect(() => () => takeoverFocus.current?.abort(), []);
  const onNavigation = useCallback((target: AssistantDataTarget, id: string) => {
    const owner = navigation.current, element = panel.current;
    if (!assistantOpen.get() || element === null || element.hidden || owner.list || owner.conversationId !== id || owner.onOpenTarget === undefined) return;
    takeoverFocus.current?.abort();
    if (element.contains(document.activeElement) || document.activeElement === document.body) {
      focusComposer.current = id;
      if (target.kind === "page" || target.kind === "workbook") takeoverFocus.current = watchTakeover(element, () => restoreComposer(id));
    }
    owner.onOpenTarget(target);
  }, [panel, restoreComposer]);
  useLayoutEffect(() => {
    const id = focusComposer.current;
    focusComposer.current = undefined;
    if (id !== undefined) restoreComposer(id);
  });
  return onNavigation;
}

type ShellAssistantInput = Readonly<{ shell: HubShellProps; session: HistorySession; model: ChatModel; client: ReturnType<typeof useHubAssistant>["client"]; panel: PanelRef; list: boolean }>;

function useShellAssistant({ shell, session, model, client, panel, list }: ShellAssistantInput): Served {
  const { toast } = useToasts();
  const onNavigation = useComposerFocus({ panel, onOpenTarget: shell.onOpenTarget, conversationId: model.currentId, list });
  const { history, preferenceChanged, assistantOpened, modelPreference } = session;
  const servedController = useAssistantController(client, shell.authority, shell.subjectRef, false, model.currentId, shell.commands, { history, preferenceChanged, readModels: assistantOpened, toast, onNavigation });
  const { models: catalog, chooseModel } = servedController;
  const choose = useRef(chooseModel);
  choose.current = chooseModel;
  useEffect(() => {
    publishAssistantModelChoice(modelPreference === undefined || catalog === undefined ? undefined : { preference: modelPreference, models: catalog, choose: preference => choose.current(preference) });
    return () => publishAssistantModelChoice(undefined);
  }, [modelPreference, catalog]);
  return session.historyPending ? { ...servedController, canCompose: false } : servedController;
}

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

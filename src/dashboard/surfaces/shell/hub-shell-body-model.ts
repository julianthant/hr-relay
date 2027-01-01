import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAssistantController } from "../assistant/assistant-controller-model.js";
import { useDashboardClient } from "../../state/client-context-model.js";
import { useToasts } from "../../ds/primitives/toast-model.js";
import { publishAssistantModelChoice } from "./assistant-approval-model.js";
import { assistantOpen, focusAssistantLauncher, useAssistantOpen } from "./assistant-launcher-model.js";
import { createLocalHubChatsPort, useHubChats, useHubPanelPosition, useLogsTop, type HubChatsPort } from "./hub-shell-model.js";
import { useHubAssistant } from "./hub-assistant-model.js";
import { FirstScreenRevealedContext } from "../../app/startup/first-screen.js";
import { useAssistantHistory, type AssistantHistory } from "../assistant/assistant-history-model.js";
import type { AssistantDataTarget } from "../../../models/dashboard/assistant.js";
import { shortcutActionForEvent, useShortcutPreferences } from "../settings/navigation/keyboard-preferences-model.js";
import type { HubShellProps } from "./hub-shell.js";

export type ShellHistory = ReturnType<typeof useAssistantHistory>;
export type ChatModel = ReturnType<typeof useHubChats>;
export type HubRunAside = Readonly<{ active: boolean; open: () => void; resume: () => void }>;
type EditKind = "rename" | "delete";
export type EditChat = (kind: EditKind, id: string) => void;
export type ChatEditor = ReturnType<typeof useChatEditing>[0];
export type HistoryFilter = ReturnType<typeof useHistoryList>[4];
type PanelRef = ReturnType<typeof useHubPanelPosition>["element"];

function keepsNativeKey(event: KeyboardEvent): boolean {
  const target = event.target;
  return target instanceof HTMLElement
    && !event.metaKey && !event.ctrlKey && !event.altKey
    && target.closest('input, textarea, select, button, [contenteditable]:not([contenteditable="false"])') !== null;
}

function toggleFromKeyboard(panel: HTMLElement | null): void {
  const closesUnderFocus = panel?.contains(document.activeElement) ?? false;
  assistantOpen.toggle();
  if (closesUnderFocus) focusAssistantLauncher();
}

export function useShellPanel(settingsOpen: boolean, runAside?: HubRunAside) {
  const panelPosition = useHubPanelPosition(4);
  const { element, reset } = panelPosition;
  const opened = useAssistantOpen();
  useLogsTop(opened && !settingsOpen && (runAside === undefined || runAside.active));
  const revealed = useContext(FirstScreenRevealedContext);
  const preferences = useShortcutPreferences();
  useEffect(() => {
    const toggle = (event: KeyboardEvent) => {
      if (!revealed || settingsOpen || event.defaultPrevented || event.isComposing || event.repeat || keepsNativeKey(event)) return;
      if (shortcutActionForEvent(event, preferences) !== "assistant") return;
      event.preventDefault();
      panelPosition.reset();
      if (runAside === undefined) toggleFromKeyboard(panelPosition.element.current);
      else if (runAside.active) runAside.resume();
      else runAside.open();
    };
    document.addEventListener("keydown", toggle);
    return () => document.removeEventListener("keydown", toggle);
  }, [settingsOpen, panelPosition, revealed, preferences, runAside]);
  return [opened, element, reset] as const;
}

export function useShellHistory(client: Parameters<typeof useAssistantHistory>[0], authority: unknown, rows: Parameters<typeof useAssistantHistory>[3]) {
  return [useAssistantHistory(client, true, authority, rows), useState(false)] as const;
}

export function useHistoryList([listed, keepListed]: readonly [boolean, (listed: boolean) => void]) {
  const [list, setList] = useState(listed);
  const listHeading = useRef<HTMLDivElement>(null);
  const leavingToTrigger = useRef(false);
  useLayoutEffect(() => {
    if (list) listHeading.current?.focus();
    else if (leavingToTrigger.current) document.querySelector<HTMLElement>('#hub-shell-assistant .hub-panel-header [aria-label="History"]')?.focus();
    leavingToTrigger.current = false;
    if (!list) keepListed(false);
  }, [list, keepListed]);
  const [tab, setTab] = useState<"chats" | "activity">("chats");
  const [query, setQuery] = useState("");
  const back = () => {
    leavingToTrigger.current = true;
    setList(false);
  };
  return [list, setList, listHeading, back, [tab, setTab, query, setQuery] as const] as const;
}

export function useShellChats(chatsPort: HubChatsPort | undefined, history: AssistantHistory | undefined) {
  const localChats = useMemo(() => history?.chats ?? createLocalHubChatsPort(), [history]);
  const model = useHubChats(chatsPort ?? localChats);
  const assistant = useHubAssistant((id, title) => { if (model.chats.some(chat => chat.id === id)) void model.nameAutomatically(id, title); }, history);
  return [model, assistant] as const;
}

export function useChatEditing(model: ChatModel) {
  const [editing, setEditing] = useState<readonly [kind: EditKind, id: string]>();
  const [title, setTitle] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const returnFocus = useRef<HTMLElement | null>(null);
  const edit: EditChat = (kind, id) => {
    const chat = model.chats.find(chat => chat.id === id);
    if (!chat) throw new Error("HUB_CHAT_UNAVAILABLE");
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setTitle(chat.title);
    setEditing([kind, id]);
  };
  return [[editing, setEditing, title, setTitle, returnFocus] as const, edit, announcement, setAnnouncement] as const;
}

function watchTakeover(element: HTMLElement, onSettings: () => void): AbortController {
  const watch = new window.AbortController();
  const { signal } = watch;
  document.addEventListener("pointerdown", () => watch.abort(), { capture: true, signal });
  document.addEventListener("focusin", event => {
    const next = event.target;
    if (!(next instanceof HTMLElement) || element.contains(next)) return;
    watch.abort();
    if (next.classList.contains("settings-takeover")) onSettings();
  }, { signal });
  return watch;
}

function useComposerFocus(onOpenTarget: HubShellProps["onOpenTarget"], [panel, conversationId, list, restoreFocus]: readonly [PanelRef, string | undefined, boolean, () => void]) {
  const navigation = useRef([onOpenTarget, conversationId, list] as const);
  navigation.current = [onOpenTarget, conversationId, list];
  const focusComposer = useRef<string | undefined>(undefined);
  const takeoverFocus = useRef<AbortController | undefined>(undefined);
  const showing = useCallback((id: string) => {
    const element = panel.current, [, conversation, listed] = navigation.current;
    return !assistantOpen.get() || element === null || element.hidden || listed || conversation !== id ? undefined : element;
  }, [panel]);
  const restoreComposer = useCallback((id: string) => {
    showing(id)?.querySelector<HTMLTextAreaElement>('textarea[name="message"]')?.focus({ preventScroll: true });
  }, [showing]);
  useEffect(() => () => takeoverFocus.current?.abort(), []);
  const onNavigation = useCallback((target: AssistantDataTarget, id: string) => {
    const element = showing(id), [openTarget] = navigation.current;
    if (element === undefined || openTarget === undefined) return;
    takeoverFocus.current?.abort();
    if (element.contains(document.activeElement) || document.activeElement === document.body) {
      focusComposer.current = id;
      if (target.kind === "page" || target.kind === "workbook") takeoverFocus.current = watchTakeover(element, () => restoreComposer(id));
    }
    openTarget(target);
  }, [showing, restoreComposer]);
  useLayoutEffect(() => {
    const id = focusComposer.current;
    focusComposer.current = undefined;
    if (id !== undefined) restoreComposer(id);
    restoreFocus();
  });
  return onNavigation;
}

type AssistantReads = Readonly<{ readModels: boolean; panelOpen: boolean; conversationOpen: boolean; accountOpen: boolean }>;

export function useShellAssistant(shell: HubShellProps, history: ShellHistory, { readModels, panelOpen, conversationOpen, accountOpen }: AssistantReads,
  focus: readonly [PanelRef, string | undefined, boolean, () => void]) {
  const { toast } = useToasts();
  const onNavigation = useComposerFocus(shell.onOpenTarget, focus);
  const [, conversationId] = focus;
  const { preference } = history;
  const served = useAssistantController(useDashboardClient(), shell.authority, {
    subjectRef: shell.subjectRef, view: shell.view, runLabel: shell.runLabel, shellMounted: false, chatId: conversationId, commands: shell.commands,
    history: history.store, preferenceChanged: history.preferenceChanged, readModels: readModels && history.store !== undefined,
    panelOpen, conversationOpen, accountOpen, toast, onNavigation,
  });
  const { models, chooseModel } = served;
  const choose = useRef(chooseModel);
  choose.current = chooseModel;
  useEffect(() => {
    publishAssistantModelChoice(preference === undefined || models === undefined ? undefined : { preference, models, choose: next => choose.current(next) });
    return () => publishAssistantModelChoice(undefined);
  }, [preference, models]);
  return served;
}

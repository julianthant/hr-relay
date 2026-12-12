import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAssistantController } from "../assistant/assistant-controller-model.js";
import { useToasts } from "../../ds/ui.js";
import { publishAssistantModelChoice } from "./assistant-approval-model.js";
import { assistantOpen } from "./assistant-launcher-model.js";
import { createLocalHubChatsPort, useHubChats, type HubChatsPort, type useHubPanelPosition } from "./hub-shell-model.js";
import { useHubAssistant } from "./hub-assistant-model.js";
import { FirstScreenRevealedContext } from "../../app/startup/first-screen.js";
import type { AssistantHistory } from "../assistant/assistant-history-model.js";
import type { AssistantDataTarget, AssistantModelPreferenceView } from "../../../models/dashboard/assistant.js";
import { shortcutActionForEvent, useShortcutPreferences } from "../settings/navigation/keyboard-preferences-model.js";
import type { HubShellProps } from "./hub-shell.js";

export type HistorySession = Readonly<{ assistantOpened: boolean; history?: AssistantHistory; historyPending: boolean; historyLoading: boolean; historyNotice: string; modelPreference?: AssistantModelPreferenceView["preference"]; preferenceChanged?: (view: AssistantModelPreferenceView) => void }>;
export type ChatModel = ReturnType<typeof useHubChats>;
export type Editing = { kind: "rename" | "delete"; id: string };
export type ChatEditing = ReturnType<typeof useChatEditing>;
export type HistoryList = ReturnType<typeof useHistoryList>;
type Served = ReturnType<typeof useAssistantController>;
type PanelPosition = ReturnType<typeof useHubPanelPosition>;
type PanelRef = PanelPosition["element"];

function keepsNativeKey(event: KeyboardEvent): boolean {
  const target = event.target;
  return target instanceof HTMLElement
    && !event.metaKey && !event.ctrlKey && !event.altKey
    && target.closest('input, textarea, select, button, [contenteditable]:not([contenteditable="false"])') !== null;
}

export function useAssistantShortcut(settingsOpen: boolean, panelPosition: PanelPosition): void {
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

export function useHistoryList() {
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

export function useShellChats(chatsPort: HubChatsPort | undefined, history: AssistantHistory | undefined) {
  const localChats = useMemo(() => history?.chats ?? createLocalHubChatsPort(), [history]);
  const model = useHubChats(chatsPort ?? localChats);
  const assistant = useHubAssistant((id, title) => { if (model.chats.some(chat => chat.id === id)) void model.rename(id, title); }, history);
  return { model, assistant };
}

export function useChatEditing(model: ChatModel) {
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

type ComposerFocusInput = Readonly<{ panel: PanelRef; onOpenTarget: HubShellProps["onOpenTarget"]; conversationId: string | undefined; list: boolean }>;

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

export function useShellAssistant({ shell, session, model, client, panel, list }: ShellAssistantInput): Served {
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

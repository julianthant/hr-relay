import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { AssistantFailureCode, AssistantHistoryOperation } from "../../../models/dashboard/assistant.js";

export type AssistantEditPrecondition = Readonly<Pick<Extract<AssistantHistoryOperation, { operation: "clear" }>, "expectedRevision" | "expectedEditToken">>;
export interface HubChat { readonly id: string; readonly title: string; readonly edit?: AssistantEditPrecondition; readonly minutes: number; readonly group: "Today" | "Yesterday" | "Earlier" }
export interface HubChatsPort {
  readonly source: "local";
  read(this: void): readonly HubChat[];
  prepareEdit?(chat: HubChat, automatic?: boolean): Promise<AssistantEditPrecondition>;
  rename(id: string, title: string, edit?: AssistantEditPrecondition | null): Promise<void>;
  remove(id: string, edit?: AssistantEditPrecondition | null): Promise<void>;
  create(): Promise<HubChat>;
  selectedId?(): string | undefined;
  select?(id: string): Promise<void>;
  subscribe?(this: void, listener: () => void): () => void;
  version?(this: void): unknown;
}
export function createLocalHubChatsPort(): HubChatsPort {
  let sequence = 0;
  let chats: readonly HubChat[] = [{ id: "initial", title: "New chat", minutes: 0, group: "Today" }];
  return {
    source: "local", read: () => chats,
    async rename(id, title) {
      if (!chats.some(chat => chat.id === id)) throw new Error("HUB_CHAT_UNAVAILABLE");
      if (!title.trim() || title.trim().length > 200) throw new Error("HUB_CHAT_TITLE_INVALID");
      chats = chats.map(chat => chat.id === id ? { ...chat, title: title.trim() } : chat);
    },
    async remove(id) { if (!chats.some(chat => chat.id === id)) throw new Error("HUB_CHAT_UNAVAILABLE"); chats = chats.filter(chat => chat.id !== id); },
    async create() { const chat: HubChat = { id: `new-${++sequence}`, title: "New chat", minutes: 0, group: "Today" }; chats = [chat, ...chats]; return chat; },
  };
}
export type ChatListView = "listed" | "empty" | "no-match";
export function chatListView(chats: readonly HubChat[], query: string): ChatListView {
  if (chats.length === 0) return "empty";
  const needle = query.toLowerCase();
  return chats.some(chat => chat.title.toLowerCase().includes(needle)) ? "listed" : "no-match";
}
const noSubscribe = () => () => {};
const noVersion = () => undefined;
type Attempt = { saved: true } | { saved: false; cause: unknown };
async function attempt(work: () => Promise<void>): Promise<Attempt> {
  try {
    await work();
    return { saved: true };
  } catch (cause) { return { saved: false, cause }; }
}
function changedElsewhere(result: Attempt): boolean {
  const stale: AssistantFailureCode = 'ASSISTANT_CONVERSATION_STALE';
  return !result.saved && result.cause instanceof Error && result.cause.cause === stale;
}
function refusalText(result: Attempt, fallback: string): string {
  if (result.saved) return '';
  return result.cause instanceof Error ? result.cause.message : fallback;
}
function useChatActions(port: HubChatsPort, currentId: string | undefined, setCurrentId: (id: string) => void) {
  const [error, setError] = useState('');
  const [, setSettled] = useState(0);
  const selection = useMemo(() => ({ port, currentId }), [port, currentId]);
  const selected = useRef(selection);
  selected.current = selection;
  const prepare = async (chat: HubChat, automatic = false) => port.prepareEdit?.(chat, automatic) ?? chat.edit ?? null;
  const settle = async (work: () => Promise<void>, fallback: string) => {
    const result = await attempt(work);
    setError(refusalText(result, fallback));
    setSettled(count => count + 1);
    return result.saved;
  };
  return { error, selection,
    prepareEdit: async (chat: HubChat, active: () => boolean, open: (edit: AssistantEditPrecondition | null) => void) => {
      const result = await attempt(async () => {
        const edit = await prepare(chat);
        if (active() && selected.current === selection) open(edit);
      });
      if (active() && selected.current === selection) setError(refusalText(result, 'Chat could not be opened for editing.'));
    },
    select: (id: string) => settle(async () => { await port.select?.(id); setCurrentId(id); }, 'Chat could not be opened.'),
    rename: (id: string, title: string, edit?: AssistantEditPrecondition | null) => settle(() => port.rename(id, title, edit), 'Chat could not be renamed.'),
    nameAutomatically: async (id: string, title: string) => {
      const chat = port.read().find(row => row.id === id);
      if (chat?.title !== 'New chat' || currentId !== id) return;
      const result = await attempt(async () => {
        const edit = await prepare(chat, true);
        if (selected.current === selection) await port.rename(id, title, edit ?? undefined);
      });
      if (selected.current === selection && !result.saved && !changedElsewhere(result)) setError(refusalText(result, 'Chat could not be renamed.'));
      if (selected.current === selection) setSettled(count => count + 1);
    },
    remove: (id: string, edit?: AssistantEditPrecondition | null) => settle(() => port.remove(id, edit), 'Chat could not be deleted.'),
    create: () => settle(async () => { const chat = await port.create(); setCurrentId(chat.id); }, 'Chat could not be created.'),
  };
}

export function useHubChats(supplied?: HubChatsPort) {
  const port = useMemo(() => supplied ?? createLocalHubChatsPort(), [supplied]);
  useSyncExternalStore(port.subscribe ?? noSubscribe, port.version ?? noVersion);
  const chats = port.read();
  const [openId, setCurrentId] = useState<string | undefined>(() => port.selectedId?.() ?? chats[0]?.id);
  const currentId = chats.some(chat => chat.id === openId) ? openId : port.selectedId?.() ?? chats[0]?.id;
  return { chats, currentId, source: port.source, ...useChatActions(port, currentId, setCurrentId) };
}

export function useHubPanelPosition(inset: number, altKeyOnly = false) {
  const element = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number; moved: boolean } | null>(null);
  const moved = useRef(false);
  const place = useCallback((x: number, y: number) => {
    const panel = element.current;
    if (!panel) return;
    const box = panel.getBoundingClientRect();
    panel.style.left = `${Math.max(inset, Math.min(x, window.innerWidth - box.width - inset))}px`;
    panel.style.top = `${Math.max(inset, Math.min(y, window.innerHeight - box.height - inset))}px`;
    panel.style.right = "auto"; panel.style.bottom = "auto";
  }, [inset]);
  useEffect(() => {
    const resize = () => {
      const panel = element.current;
      if (panel?.style.left) { const box = panel.getBoundingClientRect(); place(box.left, box.top); }
    };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [place]);
  return { element, moved,
    reset(this: void) { const panel = element.current; if (panel) for (const name of ["left", "top", "right", "bottom"]) panel.style.removeProperty(name); },
    onPointerDown(this: void, event: ReactPointerEvent<HTMLElement>) {
      if (event.button !== 0 || !altKeyOnly && event.target instanceof Element && event.target.closest("button")) return;
      const panel = element.current;
      if (!panel) return;
      const box = panel.getBoundingClientRect(); moved.current = false;
      drag.current = { x: event.clientX, y: event.clientY, left: box.left, top: box.top, moved: false };
      event.currentTarget.setPointerCapture(event.pointerId);
      if (!altKeyOnly) event.preventDefault();
    },
    onPointerMove(this: void, event: ReactPointerEvent<HTMLElement>) {
      const current = drag.current;
      if (!current) return;
      const dx = event.clientX - current.x, dy = event.clientY - current.y;
      if (!altKeyOnly || Math.hypot(dx, dy) > 5) current.moved = true;
      if (current.moved) { moved.current = true; place(current.left + dx, current.top + dy); }
    },
    onPointerUp(this: void) { drag.current = null; },
    onPointerCancel(this: void) { drag.current = null; moved.current = false; },
    onKeyDown(this: void, event: ReactKeyboardEvent<HTMLElement>) {
      if (event.target !== event.currentTarget || altKeyOnly && !event.altKey) return;
      const delta = event.key === "ArrowLeft" ? [-16, 0] : event.key === "ArrowRight" ? [16, 0] : event.key === "ArrowUp" ? [0, -16] : event.key === "ArrowDown" ? [0, 16] : undefined;
      const panel = element.current;
      if (!delta || !panel) return;
      event.preventDefault(); const box = panel.getBoundingClientRect(); place(box.left + delta[0], box.top + delta[1]);
    },
  };
}

export function useLogsTop(active: boolean) {
  useEffect(() => {
    if (!active) return;
    const root = document.documentElement;
    const measure = () => {
      const column = document.querySelector(".dashboard-log-column"), card = column?.firstElementChild;
      if (card) root.style.setProperty("--logs-top", `${String(Math.round(card.getBoundingClientRect().top))}px`);
    };
    measure();
    const observer = new ResizeObserver(measure), column = document.querySelector(".dashboard-log-column");
    if (column) { observer.observe(column); for (const child of column.children) observer.observe(child); }
    window.addEventListener("resize", measure);
    return () => { observer.disconnect(); window.removeEventListener("resize", measure); root.style.removeProperty("--logs-top"); };
  }, [active]);
}

import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { AssistantFailureCode } from "../../../models/dashboard/assistant.js";

export interface HubChat { readonly id: string; readonly title: string; readonly minutes: number; readonly group: "Today" | "Yesterday" | "Earlier" }
export interface HubChatsPort {
  readonly source: "local";
  read(this: void): readonly HubChat[];
  rename(id: string, title: string): Promise<void>;
  remove(id: string): Promise<void>;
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
export function useHubChats(supplied?: HubChatsPort) {
  const port = useMemo(() => supplied ?? createLocalHubChatsPort(), [supplied]);
  useSyncExternalStore(port.subscribe ?? noSubscribe, port.version ?? noVersion);
  const [, setSettled] = useState(0);
  const chats = port.read();
  const [openId, setCurrentId] = useState<string | undefined>(() => port.selectedId?.() ?? chats[0]?.id);
  const currentId = chats.some(chat => chat.id === openId) ? openId : port.selectedId?.() ?? chats[0]?.id;
  const [error, setError] = useState('');
  const settle = async (work: () => Promise<void>, fallback: string) => {
    const result = await attempt(work);
    setError(refusalText(result, fallback));
    setSettled(count => count + 1);
    return result.saved;
  };
  return { chats, currentId, error, source: port.source,
    select: (id: string) => settle(async () => { await port.select?.(id); setCurrentId(id); }, 'Chat could not be opened.'),
    rename: (id: string, title: string) => settle(() => port.rename(id, title), 'Chat could not be renamed.'),
    nameAutomatically: async (id: string, title: string) => {
      const result = await attempt(() => port.rename(id, title));
      if (!result.saved && !changedElsewhere(result)) setError(refusalText(result, 'Chat could not be renamed.'));
      setSettled(count => count + 1);
    },
    remove: (id: string) => settle(() => port.remove(id), 'Chat could not be deleted.'),
    create: () => settle(async () => { const chat = await port.create(); setCurrentId(chat.id); }, 'Chat could not be created.'),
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

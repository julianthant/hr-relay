import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import type { AssistantFailureCode, AssistantHistoryOperation } from "../../../models/dashboard/assistant.js";

export type AssistantEditPrecondition = Readonly<Pick<Extract<AssistantHistoryOperation, { operation: "clear" }>, "expectedRevision" | "expectedEditToken">>;
export interface HubChat {
  readonly id: string; readonly title: string; readonly edit?: AssistantEditPrecondition; readonly replaceDraft?: object;
  readonly minutes: number; readonly group: "Today" | "Yesterday" | "Earlier";
}
export interface HubChatsPort {
  readonly source: "local";
  read(this: void): readonly HubChat[];
  prepareEdit?(this: void, chat: HubChat, automatic?: boolean): Promise<AssistantEditPrecondition>;
  rename(id: string, title: string, edit?: AssistantEditPrecondition | null): Promise<void>;
  remove(id: string, edit?: AssistantEditPrecondition | null): Promise<void>;
  create(signal?: AbortSignal): Promise<HubChat>;
  selectedId?(): string | undefined;
  select?(id: string, signal?: AbortSignal, replaceDraft?: object, shownId?: string): Promise<void>;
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
type Choice = { readonly selecting: string | undefined; readonly abort: AbortController; settled?: boolean };
function replaceChoice(choice: RefObject<Choice | undefined>, next?: Choice): void {
  choice.current?.abort.abort();
  choice.current = next;
}
type ChatSelection = Readonly<{ port: HubChatsPort; currentId: string | undefined }>;
function chatEdits({ port, currentId }: ChatSelection, shown: () => boolean, setError: (text: string) => void, redraw: () => void) {
  const prepare = async (chat: HubChat, automatic = false) => port.prepareEdit?.(chat, automatic) ?? chat.edit ?? null;
  return {
    prepareEdit: async (chat: HubChat, active: () => boolean, open: (edit: AssistantEditPrecondition | null) => void) => {
      const result = await attempt(async () => {
        const edit = await prepare(chat);
        if (active() && shown()) open(edit);
      });
      if (active() && shown()) setError(refusalText(result, 'Chat could not be opened for editing.'));
    },
    nameAutomatically: async (id: string, title: string) => {
      const chat = port.read().find(row => row.id === id);
      if (chat?.title !== 'New chat' || currentId !== id) return;
      const result = await attempt(async () => {
        const edit = await prepare(chat, true);
        if (shown()) await port.rename(id, title, edit);
      });
      if (shown() && !result.saved && !changedElsewhere(result)) setError(refusalText(result, 'Chat could not be renamed.'));
      if (shown()) redraw();
    },
  };
}
export function useHubChats(supplied?: HubChatsPort) {
  const port = useMemo(() => supplied ?? createLocalHubChatsPort(), [supplied]);
  useSyncExternalStore(port.subscribe ?? noSubscribe, port.version ?? noVersion);
  const [, setSettled] = useState(0);
  const chats = port.read();
  const [openId, setCurrentId] = useState<string | undefined>(() => port.selectedId?.() ?? chats[0]?.id);
  const currentId = chats.some(chat => chat.id === openId) ? openId : port.selectedId?.() ?? chats[0]?.id;
  const [error, setError] = useState('');
  const choice = useRef<Choice>(undefined);
  const selection = useMemo(() => ({ port, currentId }), [port, currentId]);
  const selected = useRef(selection);
  selected.current = selection;
  const redraw = () => setSettled(count => count + 1);
  const settle = async (work: () => Promise<void>, fallback: string, current = () => true) => {
    const result = await attempt(work);
    if (current()) setError(refusalText(result, fallback));
    redraw();
    return result.saved && current();
  };
  const choose = async (selecting: string | undefined, work: (signal: AbortSignal) => Promise<string>, fallback: string) => {
    const own: Choice = { selecting, abort: new AbortController() };
    replaceChoice(choice, own);
    const current = () => choice.current === own;
    const opened = await settle(async () => {
      const id = await work(own.abort.signal);
      if (current()) setCurrentId(id);
    }, fallback, current);
    own.settled = true;
    if (opened) choice.current = undefined;
    return opened;
  };
  return { chats, currentId, error, selection, source: port.source, ...chatEdits(selection, () => selected.current === selection, setError, redraw),
    rename: (id: string, title: string, edit?: AssistantEditPrecondition | null) => settle(() => port.rename(id, title, edit), 'Chat could not be renamed.'),
    remove: (id: string, edit?: AssistantEditPrecondition | null) => settle(() => port.remove(id, edit), 'Chat could not be deleted.'),
    select: (id: string, replaceDraft?: object) => choice.current?.selecting === id && !choice.current.settled ? Promise.resolve(false)
      : choose(id, async signal => {
        await port.select?.(id, signal, replaceDraft, currentId);
        return id;
      }, 'Chat could not be opened.'),
    dropSelection: () => {
      if (choice.current?.selecting === undefined) return;
      replaceChoice(choice);
      setError('');
    },
    create: () => choose(undefined, async signal => (await port.create(signal)).id, 'Chat could not be created.'),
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

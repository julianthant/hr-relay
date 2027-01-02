import { useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from "react";
import { History, MessageSquare, Pencil, Plus, Search, Trash2, X } from "lucide-react";
import { Button, Dialog, DialogBody, DialogContent, DialogFooter, EmptyState, FailureNotice, Input, SearchInput, SegmentedChoice, Tooltip } from "../../ds/ui.js";
import { useDashboardClient, useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { AssistantServedActivity } from "./assistant-thread.js";
import { shortAge } from "../notifications/notifications-view-model.js";
import { chatListView } from "./hub-shell-model.js";
import type { ChatEditor, ChatModel, EditChat, HistoryFilter } from "./hub-shell-body-model.js";
import type { HubShellProps } from "./hub-shell.js";

const HISTORY_TABS = [{ value: "chats", label: "Chats" }, { value: "activity", label: "Activity" }] as const;

const iconAction = (label: string, glyph: ReactNode, onClick: () => void, disabled = false) =>
  <Tooltip content={label}><button disabled={disabled} tabIndex={0} className="hub-icon" type="button" aria-label={label} onClick={onClick}>{glyph}</button></Tooltip>;

function moveChatFocus(event: ReactKeyboardEvent<HTMLDivElement>): void {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.target instanceof HTMLInputElement) return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  if (index < 0) return;
  event.preventDefault();
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
  buttons[next]?.focus();
}

function chatRow(chat: ChatModel["chats"][number], current: boolean, onOpen: () => void, edit: EditChat | undefined) {
  const { id, title, minutes } = chat;
  return <div className="hub-chat-row" key={id} data-current={current} onKeyDown={event => {
    if (edit !== undefined && (event.key === "Delete" || event.key === "Backspace")) {
      event.preventDefault();
      edit("delete", chat);
    }
  }}><button tabIndex={0} className="hub-chat-open" type="button" aria-current={current ? "true" : undefined} onClick={onOpen}>
    <strong>{title}</strong>
    {!current && chat.replaceDraft ? <span>Replace unsaved text with saved text</span> : <small>{shortAge(minutes)}{current && " · Current"}</small>}
  </button>
    {iconAction(`Rename chat ${title}`, <Pencil aria-hidden />, () => edit?.("rename", chat), edit === undefined)}{iconAction(`Delete chat ${title}`, <Trash2 aria-hidden />, () => edit?.("delete", chat), edit === undefined)}</div>;
}

async function openChat(model: ChatModel, chat: ChatModel["chats"][number], onLeave: () => void): Promise<void> {
  if (await model.select(chat.id, chat.id === model.currentId ? undefined : chat.replaceDraft)) onLeave();
}

function chatGroups(model: ChatModel, query: string, edit: EditChat | undefined, onLeave: () => void) {
  const chatList = chatListView(model.chats, query);
  if (chatList === "empty") return <EmptyState icon={<MessageSquare aria-hidden />} title="No chats yet" />;
  if (chatList === "no-match") return <EmptyState icon={<Search aria-hidden />} title="No matching chats" />;
  return (["Today", "Yesterday", "Earlier"] as const).map(group => {
    const rows = model.chats.filter(chat => chat.group === group && chat.title.toLowerCase().includes(query.toLowerCase()));
    return rows.length > 0 && <section className="hub-chat-group" key={group}><h3>{group}</h3>{rows.map(chat => chatRow(chat, chat.id === model.currentId, () => {
      void openChat(model, chat, onLeave);
    }, edit))}</section>;
  });
}

type ChatHistoryProps = {
  heading: RefObject<HTMLDivElement | null>; filter: HistoryFilter; model: ChatModel; edit: EditChat;
  onBack: () => void; onNewChat: () => void; onClose: () => void; onLeave: () => void; onOpenTarget: HubShellProps["onOpenTarget"];
  reads: Readonly<{ failed: boolean; onRetry: () => void }>;
};

export function ChatHistory({ heading, filter: [tab, setTab, query, setQuery], model, edit, onBack, onNewChat, onClose, onLeave, onOpenTarget, reads }: ChatHistoryProps) {
  const [activityFailed, setActivityFailed] = useState(false);
  const client = useDashboardClient();
  const reason = useDashboardReadOnlyReason();
  const searchable = tab === "chats" ? !reads.failed : !activityFailed;
  const placeholder = tab === "chats" ? "Search chats" : "Search activity";
  return <><header className="hub-slot-header"><div className="hub-slot-title" ref={heading} tabIndex={-1}><span>History</span></div><div className="hub-header-actions">
    {iconAction("History", <History aria-hidden />, onBack)}{iconAction("New chat", <Plus aria-hidden />, onNewChat, reason !== undefined)}{iconAction("Close assistant", <X aria-hidden />, onClose)}
  </div></header>
  <div className="hub-history"><div className="hub-history-bar">
    {searchable && <SearchInput aria-label={placeholder} placeholder={placeholder} value={query} onChange={event => setQuery(event.target.value)} />}
    <SegmentedChoice hideLabel label="History" value={tab} options={HISTORY_TABS} onChange={setTab} /></div>
    {tab === "chats" && reads.failed ? <FailureNotice empty className="h-auto flex-1" sentence="Could not load chats" action={{ label: "Retry", onClick: reads.onRetry }} />
      : tab === "chats" ? <div className="hub-transcript hub-chat-list" onKeyDown={moveChatFocus}>
      {model.error && <FailureNotice form="row" className="mb-3" sentence={model.error} />}
      {chatGroups(model, query, reason === undefined ? edit : undefined, onLeave)}
    </div> : <div className="hub-transcript flex flex-col">
      {client.assistantActivity ? <AssistantServedActivity query={query} read={signal => client.assistantActivity!(signal)} onOpen={onOpenTarget} onFailed={setActivityFailed} />
        : <EmptyState icon={<History aria-hidden />} title="No activity today" />}
    </div>}
  </div></>;
}

function takeFocus(target: HTMLElement | null | undefined): boolean {
  if (!target?.isConnected || target === document.body || target.closest("[hidden], [inert]")) return false;
  target.focus({ preventScroll: true });
  return document.activeElement === target;
}

function restoreEditFocus(trigger: HTMLElement | null, heading: HTMLElement | null): void {
  const chat = heading?.closest(".hub-slot")?.querySelector<HTMLElement>(".hub-chat-open");
  [trigger, chat, heading, document.querySelector<HTMLElement>("[data-assistant-launcher]")].some(takeFocus);
}

type EditChatProps = { heading: RefObject<HTMLDivElement | null>; editor: ChatEditor; model: ChatModel; onSaved: (id: string, renamed: boolean) => void };

export function EditChatDialog({ heading, editor: [editing, setEditing, title, setTitle, returnFocus], model, onSaved }: EditChatProps) {
  const [saving, setSaving] = useState(false);
  const writable = useDashboardReadOnlyReason() === undefined;
  const rename = editing?.[0] === "rename";
  const close = () => setEditing(undefined);
  const submit = () => {
    if (!writable || !editing || saving) return;
    const [, id, precondition] = editing;
    setSaving(true);
    void (rename ? model.rename(id, title, precondition) : model.remove(id, precondition)).then(saved => {
      setSaving(false);
      close();
      if (saved) onSaved(id, rename);
    });
  };
  return <Dialog open={writable && editing !== undefined} onOpenChange={open => { if (!open) close(); }}><DialogContent size="sm" title={rename ? "Rename chat" : "Delete chat?"}
    description={rename ? undefined : <span className="[overflow-wrap:anywhere]">“{title}” cannot be restored</span>}
    onCloseAutoFocus={event => {
      event.preventDefault();
      restoreEditFocus(returnFocus.current, heading.current);
    }}>
    <form className="contents" onSubmit={event => {
      event.preventDefault();
      submit();
    }}>
      {rename && <DialogBody>
        <Input aria-label="Chat title" autoComplete="off" maxLength={200} value={title} onFocus={event => event.target.select()} onChange={event => setTitle(event.target.value)} />
      </DialogBody>}
      <DialogFooter><Button variant="secondary" type="button" onClick={close}>Cancel</Button>
        <Button variant={editing && !rename ? "danger" : "primary"} type="submit" aria-busy={saving || undefined} disabled={saving || rename && !title.trim()}>
          {rename ? "Save" : "Delete"}</Button></DialogFooter>
    </form></DialogContent></Dialog>;
}

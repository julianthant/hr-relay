import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { History, Pencil, Plus, Trash2, X } from "lucide-react";
import { Button, Dialog, DialogBody, DialogContent, DialogFooter, EmptyState, Input, SearchInput, SegmentedChoice } from "../../ds/ui.js";
import { useDashboardClient } from "../../state/client-context.js";
import { AssistantServedActivity } from "./assistant-thread.js";
import { chatAge, chatListView } from "./hub-shell-model.js";
import type { ChatEditing, ChatModel, Editing, HistoryList } from "./hub-shell-body-model.js";
import type { HubShellProps } from "./hub-shell.js";

const HISTORY_TABS = [{ value: "chats", label: "Chats" }, { value: "activity", label: "Activity" }] as const;

function IconAction({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return <button tabIndex={0} className="hub-icon" type="button" aria-label={label} title={label} onClick={onClick}>{children}</button>;
}

function moveChatFocus(event: ReactKeyboardEvent<HTMLDivElement>): void {
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key) || event.target instanceof HTMLInputElement) return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  if (index < 0) return;
  event.preventDefault();
  const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length;
  buttons[next]?.focus();
}

function ChatRow({ chat, current, onOpen, edit }: { chat: ChatModel["chats"][number]; current: boolean; onOpen: () => void; edit: ChatEditing["edit"] }) {
  return <div className="hub-chat-row" data-current={current} onKeyDown={event => {
    if (event.key === "Delete" || event.key === "Backspace") { event.preventDefault(); edit("delete", chat.id); }
  }}><button tabIndex={0} className="hub-chat-open" type="button" aria-current={current ? "true" : undefined} onClick={onOpen}><strong>{chat.title}</strong><small>{chatAge(chat.minutes)}{current && " · Current"}</small></button>
    <IconAction label={`Rename chat ${chat.title}`} onClick={() => edit("rename", chat.id)}><Pencil aria-hidden /></IconAction><IconAction label={`Delete chat ${chat.title}`} onClick={() => edit("delete", chat.id)}><Trash2 aria-hidden /></IconAction></div>;
}

function ChatGroups({ model, query, edit, onPick }: { model: ChatModel; query: string; edit: ChatEditing["edit"]; onPick: (id: string) => void }) {
  const chatList = chatListView(model.chats, query);
  if (chatList === "empty") return <div className="hub-empty"><strong>No chats yet</strong>Start a new chat to ask Relay for help.</div>;
  if (chatList === "no-match") return <div className="hub-empty">No matching chats.</div>;
  return <>{(["Today", "Yesterday", "Earlier"] as const).map(group => {
    const rows = model.chats.filter(chat => chat.group === group && chat.title.toLowerCase().includes(query.toLowerCase()));
    return rows.length > 0 && <section className="hub-chat-group" key={group}><h3>{group}</h3>{rows.map(chat => <ChatRow key={chat.id} chat={chat} current={chat.id === model.currentId} onOpen={() => onPick(chat.id)} edit={edit} />)}</section>;
  })}</>;
}

export function ChatHistory({ historyList, model, edit, onPick, onOpenTarget }: { historyList: HistoryList; model: ChatModel; edit: ChatEditing["edit"]; onPick: (id: string) => void; onOpenTarget: HubShellProps["onOpenTarget"] }) {
  const client = useDashboardClient();
  const { tab, query } = historyList;
  const placeholder = tab === "chats" ? "Search chats" : "Search activity";
  return <div className="hub-history"><div className="hub-history-bar"><SearchInput aria-label={placeholder} placeholder={placeholder} value={query} onChange={event => historyList.setQuery(event.target.value)} />
    <SegmentedChoice hideLabel label="History" value={tab} options={HISTORY_TABS} onChange={historyList.setTab} /></div>
    {tab === "chats" ? <div className="hub-transcript hub-chat-list" onKeyDown={moveChatFocus}>
      {model.error && <p role="alert" className="hub-caption">{model.error}</p>}
      <ChatGroups model={model} query={query} edit={edit} onPick={onPick} />
    </div> : <div className="hub-transcript">{client.assistantActivity ? <AssistantServedActivity query={query} read={signal => client.assistantActivity!(signal)} onOpen={onOpenTarget} /> : <EmptyState title="No activity today" />}</div>}
  </div>;
}

export function LogoutDialog({ open, onOpenChange, onLogout }: { open: boolean; onOpenChange: (open: boolean) => void; onLogout: () => void }) {
  return <Dialog open={open} onOpenChange={onOpenChange}><DialogContent size="sm" title="Log out?" description="End your current Relay session?" onCloseAutoFocus={event => { event.preventDefault(); document.querySelector<HTMLButtonElement>(".hub-logout")?.focus(); }}><DialogFooter><Button variant="secondary" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" onClick={() => { onOpenChange(false); onLogout(); }}>Log out</Button></DialogFooter></DialogContent></Dialog>;
}

function restoreEditFocus(target: HTMLElement | null): void {
  (target?.isConnected ? target : document.querySelector<HTMLElement>(".hub-chat-open") ?? document.querySelector<HTMLElement>("[data-assistant-launcher]"))?.focus({ preventScroll: true });
}

export function EditChatDialog({ editor, model, onSaved }: { editor: ChatEditing; model: ChatModel; onSaved: (kind: Editing["kind"], id: string) => void }) {
  const { editing, title, saving } = editor;
  const rename = editing?.kind === "rename";
  const submit = () => {
    if (!editing || saving) return;
    const { id, kind } = editing;
    editor.setSaving(true);
    void (kind === "rename" ? model.rename(id, title) : model.remove(id)).then(saved => {
      editor.setSaving(false); editor.setEditing(undefined);
      if (saved) onSaved(kind, id);
    });
  };
  return <Dialog open={editing !== undefined} onOpenChange={open => { if (!open) editor.setEditing(undefined); }}><DialogContent size="sm" title={rename ? "Rename chat" : "Delete chat?"} description={rename ? "Keep it short and recognizable" : `Delete “${title}”? This cannot be undone.`}
    onCloseAutoFocus={event => { event.preventDefault(); restoreEditFocus(editor.returnFocus.current); }}>
    <form className="flex min-h-0 flex-col" onSubmit={event => { event.preventDefault(); submit(); }}>
      {rename && <DialogBody><Input aria-label="Chat title" autoComplete="off" maxLength={200} value={title} onFocus={event => event.target.select()} onChange={event => editor.setTitle(event.target.value)} /></DialogBody>}
      <DialogFooter><Button variant="secondary" type="button" onClick={() => editor.setEditing(undefined)}>Cancel</Button><Button variant={editing?.kind === "delete" ? "danger" : "primary"} type="submit" aria-busy={saving || undefined} disabled={saving || rename && !title.trim()}>{rename ? "Save" : "Delete"}</Button></DialogFooter>
    </form></DialogContent></Dialog>;
}

export function HistoryHeader({ historyList, onNewChat, onClose }: { historyList: HistoryList; onNewChat: () => void; onClose: () => void }) {
  const { list, setList, leavingToTrigger } = historyList;
  return <header className="hub-slot-header"><div className="hub-slot-title" ref={historyList.listHeading} tabIndex={-1}><span>History</span></div><div className="hub-header-actions">
    <IconAction label="History" onClick={() => { leavingToTrigger.current = list; setList(value => !value); }}><History aria-hidden /></IconAction><IconAction label="New chat" onClick={onNewChat}><Plus aria-hidden /></IconAction><IconAction label="Close assistant" onClick={onClose}><X aria-hidden /></IconAction>
  </div></header>;
}

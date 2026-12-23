import { Bell, CheckCheck, Icon, Info, Mail, MailOpen, Trash2, X, type IconNode } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { EmptyState, IconButton, Popover, PopoverContent, PopoverTrigger, SegmentedChoice, Skeleton, StatusIcon, Tooltip } from "../../ds/ui.js";
import { dsFocus, dsIcon } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { useServedView } from "../../state/served-clock.js";
import { LoadingRegion } from "../shared/loading/loading.js";
import { itemClearable, itemSweepable, notificationAge, notificationLead, type NotificationControl, type NotificationItem, type NotificationsState } from "./notifications-view-model.js";
import type { NotificationOpenError } from "./notification-rail-model.js";
import "./notifications-popover.css";

type RowHandlers = Readonly<{ onOpen: (item: NotificationItem) => void; onControl: (id: string, control: NotificationControl) => void; onClear: (id: string) => void; canAct: (id: string) => boolean; canClear: (id: string) => boolean }>;

function Age({ item }: { item: NotificationItem }) {
  const at = item.at;
  const age = useServedView("", now => at === undefined || now === "" ? item.age : notificationAge(at, now));
  return <span className="notice-age">{age}</span>;
}

function HeadAction({ label, icon, onClick, disabled }: { label: string; icon: ReactNode; onClick: () => void; disabled: boolean }) {
  return <Tooltip side="bottom" content={label}><IconButton variant="ghost" label={label} title="" size="sm" icon={icon} onClick={onClick} disabled={disabled} /></Tooltip>;
}

function RowAction({ label, icon, onClick, disabled }: { label: string; icon: ReactNode; onClick: () => void; disabled: boolean }) {
  return <Tooltip side="bottom" content={label}><IconButton label={label} title="" size="xs" icon={icon} onClick={onClick} disabled={disabled} /></Tooltip>;
}

function ToneIcon({ item }: { item: NotificationItem }) {
  return item.tone === "info" ? <Info aria-hidden className={cn(dsIcon.md, "shrink-0 text-[color:var(--ds-fg-muted)]")} />
    : <StatusIcon status={item.tone === "danger" ? "failed" : item.tone === "positive" ? "verifiedDone" : item.kind === "run" ? "waiting" : "doneWarnings"} />;
}

function NoticeRow({ item, handlers }: { item: NotificationItem; handlers: RowHandlers }) {
  const enabled = handlers.canAct(item.id);
  const readOnly = useDashboardReadOnlyReason() !== undefined;
  const { lead, parts } = notificationLead(item);
  const text = <>
    <span className="notice-head">
      <ToneIcon item={item} />
      {lead !== item.title && <span className="sr-only">{item.title}: </span>}
      <span className="notice-title">{lead}</span>
      {item.count !== undefined && <span className="notice-count"><span className="sr-only">{item.count} times</span><span aria-hidden>×{item.count > 999 ? "999+" : item.count}</span></span>}
      {!item.read && <><span aria-hidden className="notice-unread" /><span className="sr-only">Unread</span></>}
      <Age item={item} />
    </span>
    <span className="notice-detail">{parts.join(" · ")}</span>
  </>;
  return <li className="notice-row" data-id={item.id} data-unread={!item.read || undefined} data-gone={item.gone || undefined} data-clearable={itemClearable(item) || undefined} data-read-only-history={item.readOnlyHistory}>
    {item.gone || item.kind === "storage" ? <div className="notice-main">{text}</div>
      : <button type="button" className={cn("notice-main", dsFocus)} onClick={() => handlers.onOpen(item)} disabled={!enabled}>{text}</button>}
    {item.readOnlyHistory !== true && <span className="notice-action">
      <RowAction label={item.read ? "Mark as unread" : "Mark as read"} icon={item.read ? <Mail aria-hidden className={dsIcon.md} /> : <MailOpen aria-hidden className={dsIcon.md} />}
        onClick={() => handlers.onControl(item.id, item.read ? "unread" : "read")} disabled={!enabled || readOnly} />
      {itemClearable(item) && <RowAction label="Clear notification" icon={<X aria-hidden className={dsIcon.md} />} onClick={() => handlers.onClear(item.id)} disabled={!handlers.canClear(item.id)} />}
    </span>}
  </li>;
}

function NoticeGroup({ label, items, handlers }: { label: string; items: readonly NotificationItem[]; handlers: RowHandlers }) {
  return <section aria-label={label} className="notice-group"><h3 className="notice-group-label">{label}</h3>
    <ul className="notice-list">{items.map(item => <NoticeRow key={item.id} item={item} handlers={handlers} />)}</ul></section>;
}

export type NotificationsShow = "all" | "unread";
const SHOW_OPTIONS = [{ value: "all", label: "All" }, { value: "unread", label: "Unread" }] as const;

function noticeGroups(items: readonly NotificationItem[]) {
  const needsYou = items.filter(item => item.standing === true || (item.priority && !item.read));
  const history = items.filter(item => item.readOnlyHistory === true && !needsYou.includes(item));
  const rest = items.filter(item => !needsYou.includes(item) && !history.includes(item));
  return { needsYou, history, rest };
}

function NoticeList({ state, all, items, show, handlers }: Readonly<{
  state: NotificationsState; all: readonly NotificationItem[]; items: readonly NotificationItem[]; show: NotificationsShow; handlers: RowHandlers;
}>) {
  if (state.state === "loading") return <LoadingRegion label="Loading notifications"><div aria-hidden className="notice-loading">{[0, 1, 2, 3].map(index => <Skeleton key={index} className="h-14" />)}</div></LoadingRegion>;
  if (state.state === "unavailable") return <EmptyState className="notice-empty" icon={<Bell aria-hidden className={dsIcon.lg} />}
    title={<span role="alert">Notifications unavailable</span>} description={state.reason} />;
  const filtered = show === "unread" && all.length > 0;
  if (items.length === 0) return <EmptyState className="notice-empty" icon={<Bell aria-hidden className={dsIcon.lg} />} title={filtered ? "No unread notifications" : "No notifications"} />;
  const { needsYou, history, rest } = noticeGroups(items);
  return <>
    {needsYou.length > 0 && <NoticeGroup label="Needs you" items={needsYou} handlers={handlers} />}
    {rest.length > 0 && <NoticeGroup label="Earlier" items={rest} handlers={handlers} />}
    {history.length > 0 && <NoticeGroup label="History" items={history} handlers={handlers} />}
  </>;
}

const OPEN_BELL: IconNode = [
  ["path", { key: "clapper", d: "M10.268 21a2 2 0 0 0 3.464 0" }],
  ["path", { key: "outline", d: "M11.68 2.009A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673c-.824-.85-1.678-1.731-2.21-3.348" }],
  ["circle", { key: "dot", className: "notice-bell-dot", cx: 19.5, cy: 4.5, r: 4.5 }],
];

function BellIcon({ unread }: Readonly<{ unread: number }>) {
  return unread > 0 ? <Icon iconNode={OPEN_BELL} aria-hidden className="size-4" /> : <Bell aria-hidden className="size-4" />;
}

type FocusMove = { cleared: readonly string[]; after?: readonly (string | undefined)[] };

function noticeRows(scroll: HTMLDivElement | null): HTMLElement[] {
  return [...(scroll?.querySelectorAll<HTMLElement>("li.notice-row") ?? [])];
}

function rowAfterClear(move: FocusMove, scroll: HTMLDivElement | null): HTMLElement | null | undefined {
  const rows = noticeRows(scroll).filter(row => row.querySelector("button.notice-main:not(:disabled)") !== null);
  const next = move.after === undefined ? rows[0] : move.after.map(id => rows.find(row => row.dataset.id === id)).find(row => row !== undefined);
  return next?.querySelector<HTMLElement>("button.notice-main");
}

type NotificationsView = Readonly<{ open: boolean; onOpenChange: (open: boolean) => void; show: NotificationsShow; onShow: (show: NotificationsShow) => void }>;
type NotificationsActions = RowHandlers & Readonly<{ onReadAll: () => void; onClearAll: () => void }>;

export function NotificationsPopover({ state, view: { open, onOpenChange, show, onShow }, actions: { onReadAll, onClearAll, onClear, ...handlers }, notice = "", openError }: Readonly<{
  state: NotificationsState; view: NotificationsView; actions: NotificationsActions; notice?: string; openError?: NotificationOpenError | undefined;
}>) {
  const reason = useDashboardReadOnlyReason();
  const all = state.state === "ready" ? state.items : [];
  const unread = all.filter(item => !item.read).length;
  const items = show === "unread" ? all.filter(item => !item.read) : all;
  const clearable = items.filter(item => itemSweepable(item) && handlers.canClear(item.id));
  const headRef = useRef<HTMLElement>(null), scrollRef = useRef<HTMLDivElement>(null);
  const focusedRow = useRef<HTMLElement | null>(null);
  const [moveFocus, setMoveFocus] = useState<FocusMove>();
  useLayoutEffect(() => {
    if (focusedRow.current !== null && !focusedRow.current.isConnected && document.activeElement === document.body) {
      headRef.current?.focus();
    }
    if (moveFocus === undefined || items.some(item => moveFocus.cleared.includes(item.id))) return;
    (rowAfterClear(moveFocus, scrollRef.current) ?? headRef.current)?.focus();
    setMoveFocus(undefined);
  }, [moveFocus, items]);
  const clearRow = (id: string) => {
    const rows = noticeRows(scrollRef.current), index = rows.findIndex(row => row.dataset.id === id);
    setMoveFocus({ cleared: [id], after: [...rows.slice(index + 1), ...rows.slice(0, Math.max(index, 0)).reverse()].map(row => row.dataset.id) });
    onClear(id);
  };
  const rowHandlers = { ...handlers, onClear: clearRow };
  const label = state.state === "loading" ? "Notifications loading" : state.state === "unavailable" ? "Notifications unavailable" : `Notifications, ${unread} unread`;
  return <Popover modal open={open} onOpenChange={onOpenChange}>
    <Tooltip side="bottom" content="Notifications" {...(open ? { open: false as const } : {})}><PopoverTrigger asChild>
      <IconButton variant="ghost" size="sm" className="notice-bell" label={label} title="" icon={<BellIcon unread={unread} />} />
    </PopoverTrigger></Tooltip>
    <PopoverContent title="Notifications" hideTitle side="bottom" align="start" sideOffset={8} className="notice-popover font-ui outline-none"
      onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement).focus(); }}>
      <header ref={headRef} tabIndex={-1} className={cn("notice-popover-head", dsFocus)}>
        <p className="notice-popover-title">Notifications</p>
        <SegmentedChoice label="Show" hideLabel value={show} options={SHOW_OPTIONS} onChange={onShow} />
        <span className="notice-popover-actions">
          <HeadAction label="Mark all read" icon={<CheckCheck aria-hidden className={dsIcon.md} />} onClick={onReadAll} disabled={reason !== undefined || unread === 0} />
          <HeadAction label="Clear all" icon={<Trash2 aria-hidden className={dsIcon.md} />} onClick={() => {
            setMoveFocus({ cleared: clearable.map(item => item.id) });
            onClearAll();
          }} disabled={reason !== undefined || clearable.length === 0} />
        </span>
      </header>
      <div ref={scrollRef} className="notice-popover-scroll" onFocusCapture={event => {
        if (event.target instanceof HTMLElement) focusedRow.current = event.target;
      }}>
        <NoticeList state={state} all={all} items={items} show={show} handlers={rowHandlers} />
      </div>
      {notice !== "" && <p role="status" className="notice-status">{notice}</p>}
      <p role="status" className={openError === undefined ? "sr-only" : "notice-status"}>{openError !== undefined && <span key={openError.revision}>{openError.message}</span>}</p>
    </PopoverContent>
  </Popover>;
}

import { Bell, CheckCheck, Trash2 } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { EmptyState, IconButton, Popover, PopoverContent, PopoverTrigger, SegmentedChoice, Skeleton, Tooltip } from "../../ds/ui.js";
import { dsFocus, dsIcon } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { LoadingRegion } from "../shared/loading/loading.js";
import { entriesAround, entryAfterClear, moveBetweenNotices, type FocusMove } from "./notice-focus-model.js";
import { NoticeRow, type RowHandlers } from "./notice-row.js";
import { noticeSections, type NoticeSection } from "./notice-rows-model.js";
import { itemSweepable, type NotificationItem, type NotificationsState } from "./notifications-view-model.js";
import type { NotificationOpenError } from "./notification-rail-model.js";
import "./notifications-popover.css";

function HeadAction({ label, icon, onClick, disabled }: { label: string; icon: ReactNode; onClick: () => void; disabled: boolean }) {
  return <Tooltip side="bottom" content={label}><IconButton variant="ghost" label={label} title="" size="sm" icon={icon} onClick={onClick} disabled={disabled} /></Tooltip>;
}

function NoticeGroup({ section: { label, rows }, handlers }: { section: NoticeSection; handlers: RowHandlers }) {
  return <section aria-label={label} className="notice-group"><h3 className="notice-group-label">{label}</h3>
    <ul className="notice-list">{rows.map(row => <NoticeRow key={row.key} row={row} handlers={handlers} />)}</ul></section>;
}

export type NotificationsShow = "all" | "unread";
const SHOW_OPTIONS = [{ value: "all", label: "All" }, { value: "unread", label: "Unread" }] as const;

function NoticeList({ state, all, items, show, handlers }: Readonly<{
  state: NotificationsState; all: readonly NotificationItem[]; items: readonly NotificationItem[]; show: NotificationsShow; handlers: RowHandlers;
}>) {
  if (state.state === "loading") return <LoadingRegion label="Loading notifications"><div aria-hidden className="notice-loading">{[0, 1, 2, 3].map(index => <Skeleton key={index} className="h-14" />)}</div></LoadingRegion>;
  if (state.state === "unavailable") return <EmptyState className="notice-empty" icon={<Bell aria-hidden className={dsIcon.lg} />}
    title={<span role="alert">Notifications unavailable</span>} description={state.reason} />;
  const filtered = show === "unread" && all.length > 0;
  if (items.length === 0) return <EmptyState className="notice-empty" icon={<Bell aria-hidden className={dsIcon.lg} />} title={filtered ? "No unread notifications" : "No notifications"} />;
  return noticeSections(items).map(section => <NoticeGroup key={section.label} section={section} handlers={handlers} />);
}

function BellIcon({ unread }: Readonly<{ unread: number }>) {
  return <><Bell aria-hidden className="size-4" />{unread > 0 && <span aria-hidden className="notice-bell-dot" />}</>;
}

type NotificationsView = Readonly<{ open: boolean; onOpenChange: (open: boolean) => void; show: NotificationsShow; onShow: (show: NotificationsShow) => void }>;
type NotificationsActions = Omit<RowHandlers, "onErase"> & Readonly<{ onClear: (...ids: readonly string[]) => void; onReadAll: () => void; onClearAll: () => void }>;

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
    (entryAfterClear(moveFocus, scrollRef.current) ?? headRef.current)?.focus();
    setMoveFocus(undefined);
  }, [moveFocus, items]);
  const erase = (key: string, erased: readonly NotificationItem[]) => {
    const ids = erased.map(item => item.id);
    setMoveFocus({ cleared: ids, after: entriesAround(scrollRef.current, key) });
    onClear(...ids);
  };
  const rowHandlers = { ...handlers, onErase: erase };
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
      <div ref={scrollRef} className="notice-popover-scroll" onKeyDown={moveBetweenNotices} onFocusCapture={event => {
        if (event.target instanceof HTMLElement) focusedRow.current = event.target;
      }}>
        <NoticeList state={state} all={all} items={items} show={show} handlers={rowHandlers} />
      </div>
      {notice !== "" && <p role="status" className="notice-status">{notice}</p>}
      <p role="status" className={openError === undefined ? "sr-only" : "notice-status"}>{openError !== undefined && <span key={openError.revision}>{openError.message}</span>}</p>
    </PopoverContent>
  </Popover>;
}

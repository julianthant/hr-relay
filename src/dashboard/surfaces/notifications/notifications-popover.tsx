import { Bell, CheckCheck, Icon, Trash2, TriangleAlert, type IconNode } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { EmptyState, IconButton, Popover, PopoverContent, PopoverTrigger, SegmentedChoice, Skeleton, Tooltip } from "../../ds/ui.js";
import { useRegisterModal } from "../../ds/primitives/overlay-model.js";
import { dsFocus, dsIcon } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { useDashboardReadOnlyReason } from "../../state/client-context-model.js";
import { useServedView } from "../../state/served-clock.js";
import { LoadingRegion } from "../shared/loading/loading.js";
import { entriesAround, entryAfterClear, entryOfNotice, moveBetweenNotices, noticeIdOf, type FocusMove } from "./notice-focus-model.js";
import { mixedWorkflows, noticeSections, personDetail, personName, rowClearable, type NoticeRowView, type NoticeSection } from "./notice-rows-model.js";
import { itemClearable, itemSweepable, listedItems, noticeTime, notificationAge, type NotificationItem, type NotificationsState } from "./notifications-view-model.js";
import type { NotificationOpenError } from "./notification-rail-model.js";
import "./notifications-popover.css";

function HeadAction({ label, icon, onClick, disabled }: { label: string; icon: ReactNode; onClick: () => void; disabled: boolean }) {
  return <Tooltip side="bottom" content={label}><IconButton variant="ghost" label={label} title="" size="sm" icon={icon} onClick={onClick} disabled={disabled} /></Tooltip>;
}

type RowHandlers = Readonly<{ onOpen: (item: NotificationItem) => void; onErase: (key: string, items: readonly NotificationItem[]) => void;
  canAct: (id: string) => boolean; canClear: (id: string) => boolean }>;
type RowDisclosure = Readonly<{ opened: ReadonlySet<string>; onToggle: (items: readonly NotificationItem[], open: boolean) => void }>;

function NoticeAge({ item }: { item: NotificationItem }) {
  const at = item.at;
  const short = useServedView("", now => at === undefined || now === "" ? item.age : noticeTime(at, now));
  const long = useServedView("", now => at === undefined || now === "" ? item.age : notificationAge(at, now));
  return <time className="notice-age" aria-label={long} {...(at === undefined ? {} : { dateTime: at })}>{short}</time>;
}

function NoticeText({ item, text, detail }: { item: NotificationItem; text: string; detail: string }) {
  return <>
    <span className="notice-head">
      <span className="notice-title">{text}</span>
      {!item.read && <span className="sr-only">, unread. </span>}
      <NoticeAge item={item} />
    </span>
    {detail !== "" && <span className="notice-detail">{detail}</span>}
  </>;
}

function NoticeTarget({ item, handlers, children }: { item: NotificationItem; handlers: RowHandlers; children: ReactNode }) {
  return item.gone || item.kind === "storage" ? <div className="notice-main">{children}</div>
    : <button type="button" className={cn("notice-main", dsFocus)} onClick={() => handlers.onOpen(item)} disabled={!handlers.canAct(item.id)}>{children}</button>;
}

function EraseAction({ id, items, handlers }: { id: string; items: readonly NotificationItem[]; handlers: RowHandlers }) {
  if (!rowClearable(items)) return null;
  const label = items.length > 1 ? `Erase all ${items.length}` : "Erase";
  return <span className="notice-action"><Tooltip side="bottom" content={label}>
    <IconButton label={label} title="" size="xs" icon={<Trash2 aria-hidden className={dsIcon.md} />}
      onClick={() => handlers.onErase(id, items)} disabled={!items.every(item => handlers.canClear(item.id))} />
  </Tooltip></span>;
}

function NoticePerson({ item, mixed, handlers }: { item: NotificationItem; mixed: boolean; handlers: RowHandlers }) {
  return <li className="notice-person" data-key={item.id}><div className="notice-line" data-clearable={itemClearable(item) || undefined}>
    <NoticeTarget item={item} handlers={handlers}><NoticeText item={item} text={personName(item) || item.title} detail={personDetail(item, mixed)} /></NoticeTarget>
    <EraseAction id={item.id} items={[item]} handlers={handlers} />
  </div></li>;
}

function NoticeRow({ row, handlers, disclosure: { opened, onToggle } }: { row: NoticeRowView; handlers: RowHandlers; disclosure: RowDisclosure }) {
  const open = row.items.some(item => opened.has(item.id));
  const listId = useId();
  const { items: [item], items, key } = row, several = items.length > 1, clearable = rowClearable(items) || undefined;
  const text = <NoticeText item={item} text={row.text} detail={row.detail} />;
  return <li className="notice-row" data-key={key} data-id={item.id} data-unread={!item.read || undefined} data-gone={item.gone || undefined}
    data-clearable={clearable} data-read-only-history={item.readOnlyHistory}>
    <div className="notice-line" data-clearable={clearable}>
      {several ? <button type="button" className={cn("notice-main", dsFocus)} aria-expanded={open} {...(open ? { "aria-controls": listId } : {})} onClick={() => onToggle(items, !open)}>{text}</button>
        : <NoticeTarget item={item} handlers={handlers}>{text}</NoticeTarget>}
      <EraseAction id={key} items={items} handlers={handlers} />
    </div>
    {several && open && <ul id={listId} className="notice-people" aria-label={row.text}>
      {items.map(person => <NoticePerson key={person.id} item={person} mixed={mixedWorkflows(items)} handlers={handlers} />)}
    </ul>}
  </li>;
}

function NoticeGroup({ section: { label, rows }, handlers, disclosure }: { section: NoticeSection; handlers: RowHandlers; disclosure: RowDisclosure }) {
  return <section aria-label={label} className="notice-group"><h3 className="notice-group-label">{label}</h3>
    <ul className="notice-list">{rows.map(row => <NoticeRow key={row.key} row={row} handlers={handlers} disclosure={disclosure} />)}</ul></section>;
}

export type NotificationsShow = "all" | "unread";
const SHOW_OPTIONS = [{ value: "all", label: "All" }, { value: "unread", label: "Unread" }] as const;

function NoticeListState({ state, filtered, empty }: Readonly<{ state: NotificationsState; filtered: boolean; empty: boolean }>) {
  if (state.state === "loading") return <LoadingRegion label="Loading notifications"><div aria-hidden className="notice-loading">{[0, 1, 2, 3].map(index => <Skeleton key={index} className="h-14" />)}</div></LoadingRegion>;
  if (state.state === "unavailable") return <EmptyState className="notice-empty" icon={<TriangleAlert aria-hidden />}
    title={<span role="alert">Could not load notifications</span>} />;
  if (!empty) return null;
  return <EmptyState className="notice-empty" icon={<Bell aria-hidden className={dsIcon.lg} />} title={filtered ? "No unread notifications" : "No notifications"} />;
}

function NoticeList({ state, items, show, handlers }: Readonly<{ state: NotificationsState; items: readonly NotificationItem[]; show: NotificationsShow; handlers: RowHandlers }>) {
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const onToggle: RowDisclosure["onToggle"] = (toggled, open) => {
    const ids = new Set(toggled.map(item => item.id));
    setOpened(previous => new Set([...[...previous].filter(id => !ids.has(id)), ...(open ? ids : [])]));
  };
  return <>
    {noticeSections(items).map(section => <NoticeGroup key={section.label} section={section} handlers={handlers} disclosure={{ opened, onToggle }} />)}
    <NoticeListState state={state} filtered={show === "unread" && listedItems(state).length > 0} empty={items.length === 0} />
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

type NotificationsView = Readonly<{ open: boolean; onOpenChange: (open: boolean) => void; show: NotificationsShow; onShow: (show: NotificationsShow) => void }>;
type NotificationsActions = Omit<RowHandlers, "onErase"> & Readonly<{ onClear: (...ids: readonly string[]) => void; onReadAll: () => void; onClearAll: () => void }>;

function InboxModalPresence() {
  useRegisterModal();
  return null;
}

function keepNewerFocus(event: Event): void {
  if (document.activeElement !== null && document.activeElement !== document.body) event.preventDefault();
}

export function NotificationsPopover({ state, view: { open, onOpenChange, show, onShow }, actions: { onReadAll, onClearAll, onClear, ...handlers }, notice = "", openError }: Readonly<{
  state: NotificationsState; view: NotificationsView; actions: NotificationsActions; notice?: string; openError?: NotificationOpenError | undefined;
}>) {
  const reason = useDashboardReadOnlyReason();
  const all = listedItems(state);
  const unread = all.filter(item => !item.read).length;
  const items = show === "unread" ? all.filter(item => !item.read) : all;
  const clearable = items.filter(item => itemSweepable(item) && handlers.canClear(item.id));
  const headRef = useRef<HTMLElement>(null), scrollRef = useRef<HTMLDivElement>(null);
  const focusedRow = useRef<HTMLElement | null>(null), focusedId = useRef<string | undefined>(undefined);
  const [moveFocus, setMoveFocus] = useState<FocusMove>();
  useLayoutEffect(() => {
    if (focusedRow.current !== null && !focusedRow.current.isConnected && document.activeElement === document.body) {
      (entryOfNotice(scrollRef.current, focusedId.current, items) ?? headRef.current)?.focus();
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
  const label = state.state === "ready" || all.length > 0 ? `Notifications, ${unread} unread` : `Notifications ${state.state}`;
  return <Popover modal open={open} onOpenChange={onOpenChange}>
    <Tooltip side="bottom" content="Notifications" {...(open ? { open: false as const } : {})}><PopoverTrigger asChild>
      <IconButton variant="ghost" size="sm" className="notice-bell" label={label} title="" icon={<BellIcon unread={unread} />} />
    </PopoverTrigger></Tooltip>
    <PopoverContent title="Notifications" hideTitle side="bottom" align="start" sideOffset={8} className="notice-popover font-ui outline-none"
      onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement).focus(); }} onCloseAutoFocus={keepNewerFocus}>
      <InboxModalPresence />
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
        if (!(event.target instanceof HTMLElement)) return;
        focusedRow.current = event.target;
        focusedId.current = noticeIdOf(event.target);
      }}>
        <NoticeList state={state} items={items} show={show} handlers={rowHandlers} />
      </div>
      {notice !== "" && <p role="status" className="notice-status">{notice}</p>}
      <p role="status" className={openError === undefined ? "sr-only" : "notice-status"}>{openError !== undefined && <span key={openError.revision}>{openError.message}</span>}</p>
    </PopoverContent>
  </Popover>;
}

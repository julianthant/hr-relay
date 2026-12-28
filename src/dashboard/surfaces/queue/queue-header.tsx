import type { ReactNode } from "react";
import { parseDate } from "@internationalized/date";
import { ListFilter, Plus } from "lucide-react";
import { BareButton, Calendar, IconButton, Tooltip } from "../../ds/ui.js";
import { dsFocus, dsText } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel,
  DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger, QueueCalendarContent,
} from "../../ds/primitives/dropdown-menu.js";
import { DropdownMenuCheckboxItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator } from "../../ds/primitives/dropdown-menu-selection.js";
import type { GroupChoice, QueueGrouping } from "./queue-grouping-model.js";
import { QUEUE_SORTS as ORDERS, type QueueOrder, type QueueSortKey } from "./queue-bands-model.js";
import type { StatusBucket } from "../shell/shell-model.js";
import { nonDefaultOptionCount, QUEUE_STATUS_FILTER_GROUPS, queueStatusFilterLabel, shownStatuses, statusFilterValue, toggleQueueFilter } from "./queue-filter-model.js";
import { formatMonthDay } from "../../lib/date-format.js";

function calendarDay(day: string, today: string) {
  try { return parseDate(day); } catch { return parseDate(today); }
}

function dayLabel(day: string): string {
  return /^\d{4}-\d{2}-\d{2}$/u.test(day) ? formatMonthDay(`${day}T00:00:00Z`, "UTC", "short") : day;
}

function OptionsTrigger({ changed }: Readonly<{ changed: number }>) {
  return <Tooltip side="bottom" content="Options">
    <DropdownMenuTrigger asChild>
      <IconButton variant="ghost" size="sm" label={changed > 0 ? `Options, ${String(changed)} changed` : "Options"} title=""
        icon={<span className="relative inline-flex"><ListFilter aria-hidden strokeWidth={1.5} />{changed > 0 && <span aria-hidden className="queue-options-badge">{changed}</span>}</span>} />
    </DropdownMenuTrigger>
  </Tooltip>;
}

function DateMenu({ today, day, onDay, held }: QueueHeaderDays) {
  return <DropdownMenuSub>
    <DropdownMenuSubTrigger>Date<span className="queue-options-value">
      {day === today && !held ? "Today" : <><span aria-hidden className="queue-options-dot" />{dayLabel(day)}</>}
    </span>
    </DropdownMenuSubTrigger>
    <QueueCalendarContent>
      <div onKeyDown={event => { if (event.key !== "Escape") event.stopPropagation(); }}>
        <Calendar stock autoFocus label="Dashboard date" value={calendarDay(day, today)} maxValue={parseDate(today)} onChange={date => onDay(date.toString())} />
        <div className="queue-date-footer"><BareButton type="button" disabled={held} className={cn("queue-date-today", dsFocus)} onClick={() => onDay(today)}>Today</BareButton></div>
      </div>
    </QueueCalendarContent>
  </DropdownMenuSub>;
}

function GroupMenu({ group, groups, onGroup }: Readonly<{ group: QueueGrouping; groups: readonly GroupChoice[]; onGroup: (next: QueueGrouping) => void }>) {
  return <DropdownMenuSub>
    <DropdownMenuSubTrigger>Group by<span className="queue-options-value">{groups.find(entry => entry.key === group)?.label}</span></DropdownMenuSubTrigger>
    <DropdownMenuSubContent aria-label="Group by" className="queue-options-sub">
      <DropdownMenuRadioGroup value={group} onValueChange={value => onGroup(value as QueueGrouping)}>
        {groups.map(({ key, label }) => <DropdownMenuRadioItem key={key} value={key}>{label}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuSubContent>
  </DropdownMenuSub>;
}

type SortProps = Readonly<{ sort: QueueSortKey; order: QueueOrder; onSort: (next: QueueSortKey, order: QueueOrder) => void }>;

function SortMenu({ sort, order, onSort }: SortProps) {
  return <DropdownMenuSub>
    <DropdownMenuSubTrigger>Sort by<span className="queue-options-value">{ORDERS.find(entry => entry.key === order)?.label}</span></DropdownMenuSubTrigger>
    <DropdownMenuSubContent aria-label="Sort by" className="queue-options-sub">
      <DropdownMenuRadioGroup value={order} onValueChange={value => {
        const next = value as QueueOrder;
        onSort(sort === "attention" ? "attention" : next, next);
      }}>
        {ORDERS.map(entry => <DropdownMenuRadioItem key={entry.key} value={entry.key}>{entry.label}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuSubContent>
  </DropdownMenuSub>;
}

function StatusMenu({ active, counts, onFilter }: Pick<QueueHeaderOptions, "active" | "counts" | "onFilter">) {
  const count = (status: StatusBucket) => counts.get(status) ?? 0;
  const [summary, ...bands] = QUEUE_STATUS_FILTER_GROUPS;
  const actions = shownStatuses(summary.statuses, active, count);
  const statuses = shownStatuses(bands.flatMap(band => band.statuses), active, count);
  const choice = (status: StatusBucket) => (
    <DropdownMenuCheckboxItem key={status} closeOnClick={false} checked={active.includes(status)}
      onCheckedChange={() => onFilter(toggleQueueFilter(active, status))}>
      <span className="flex-1">{queueStatusFilterLabel(status)}</span>
      <span className="queue-options-count">{count(status)}</span>
    </DropdownMenuCheckboxItem>
  );
  return <DropdownMenuSub>
    <DropdownMenuSubTrigger>Status<span className="queue-options-value">{statusFilterValue(active, queueStatusFilterLabel)}</span></DropdownMenuSubTrigger>
    <DropdownMenuSubContent aria-label="Filter by status" className="queue-options-sub queue-status-menu">
      {actions.map(choice)}
      {actions.length > 0 && statuses.length > 0 && <DropdownMenuSeparator />}
      {statuses.map(choice)}
    </DropdownMenuSubContent>
  </DropdownMenuSub>;
}

function AttentionToggle({ sort, order, onSort }: SortProps) {
  const on = sort === "attention";
  return <DropdownMenuCheckboxItem closeOnClick={false} className="queue-options-toggle" checked={on} onCheckedChange={checked => onSort(checked ? "attention" : order, order)}>
    Attention first
    <span aria-hidden className="ds-switch-row queue-options-switch">
      <span className={cn("ds-switch-control inline-flex items-center rounded-full", on && "ds-switch-control-checked")}>
        <span className={cn("ds-switch-thumb rounded-full", on && "ds-switch-thumb-checked")} />
      </span>
    </span>
  </DropdownMenuCheckboxItem>;
}

export type QueueHeaderDays = Readonly<{ held?: boolean; day: string; today: string; onDay: (day: string) => void }>;

export type QueueHeaderOptions = Readonly<{
  sort: QueueSortKey; order: QueueOrder; onSort: (next: QueueSortKey, order: QueueOrder) => void;
  group: QueueGrouping; groups: readonly GroupChoice[]; onGroup: (next: QueueGrouping) => void;
  active: readonly StatusBucket[]; counts: ReadonlyMap<StatusBucket, number>; hidden?: number; onFilter: (next: readonly StatusBucket[]) => void;
}>;

export function QueueHeader({ title, startId, onStartRun, dayMark, days,
  options: { sort, order: chosen, onSort, group, groups, onGroup, active, counts, hidden = 0, onFilter } }: Readonly<{
  title: string; startId: string; onStartRun: () => void; dayMark?: ReactNode;
  days: QueueHeaderDays; options: QueueHeaderOptions;
}>) {
  const { day, today, onDay, held } = days;
  const order = sort === "attention" ? chosen : sort;
  const changed = nonDefaultOptionCount({ day, today, sort, order, group, active });
  const reset = () => {
    if (day !== today && !held) onDay(today);
    onFilter(["all"]);
    onGroup("status");
    onSort("attention", "newest");
  };
  return <header aria-label="Queue header" className="queue-header">
    <Tooltip content={title} whenCut variant="wrap"><h2 className="queue-header-title">{title}</h2></Tooltip>
    {(held || day !== today) && <span className="queue-header-day">{dayLabel(day)}</span>}
    <div className="queue-header-actions" data-filtered={active.length > 0 && !active.includes("all") || undefined}>
      {dayMark}
      {hidden > 0 && <Tooltip content="Show Needs you or failed" side="bottom">
        <BareButton type="button" className={cn("queue-decisions", dsFocus)} onClick={() => onFilter(["needsYou"])}>
          {hidden} {hidden === 1 ? "needs" : "need"} you
        </BareButton>
      </Tooltip>}
      <DropdownMenu>
        <OptionsTrigger changed={changed} />
        <DropdownMenuContent aria-label="Queue options" align="end" className="queue-options-menu">
          <DropdownMenuGroup>
            <DropdownMenuLabel className={dsText.groupLabel}>Filters</DropdownMenuLabel>
            <DateMenu {...days} />
            <StatusMenu active={active} counts={counts} onFilter={onFilter} />
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuLabel className={dsText.groupLabel}>Arrangement</DropdownMenuLabel>
            <GroupMenu group={group} groups={groups} onGroup={onGroup} />
            <SortMenu sort={sort} order={order} onSort={onSort} />
            <AttentionToggle sort={sort} order={order} onSort={onSort} />
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <DropdownMenuItem className="queue-options-reset" onSelect={reset}>Reset to defaults</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Tooltip side="bottom" content="Start run">
        <IconButton id={startId} variant="ghost" size="sm" label="Start run" title="" onClick={onStartRun} icon={<Plus aria-hidden strokeWidth={1.5} />} />
      </Tooltip>
    </div>
  </header>;
}

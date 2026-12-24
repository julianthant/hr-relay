import { ChevronRight } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { formatTime } from "../../lib/date-format.js";
import { useServedView } from "../../state/served-clock.js";
import { isTerminalQueueStatus } from "../../../models/dashboard/projection.js";
import { runTiming } from "../shared/status/format.js";
import { BareButton, Tooltip } from "../../ds/ui.js";
import { dsFocus, dsText } from "../../ds/theme/tokens.js";
import { RenameableTitle } from "../shared/rename/renameable-title.js";
import { QueueMark } from "./queue-mark.js";
import { QueueRowActions } from "./queue-row-actions.js";
import { queueRowTitleTooltip } from "./queue-model.js";
import { factLead, splitRowTitle, type RowFact, type RowTag } from "./queue-row-model.js";
import type { QueueRowProps, RowDerived } from "./queue-row.js";

function QueueTag({ tag }: { tag: RowTag }) {
  return <Tooltip content={tag.title} variant="wrap"><span data-queue-labels
    className={cn(dsText.meta, "inline-flex h-5 shrink-0 items-center rounded-md border border-[color:var(--ds-border)] px-1.5 text-[color:var(--ds-fg-secondary)]")}>
    {tag.label}
  </span></Tooltip>;
}

function RowTitle({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, batch, handlers } = row;
  const { title, solo } = derived;
  const parts = splitRowTitle(title);
  const renames = batch === undefined && solo === undefined && handlers.onRenameTitle !== undefined
    && surface.actions.some(action => action.kind === "command" && action.command === "rename");
  const renamed = batch === undefined && solo === undefined ? queueRowTitleTooltip(surface) : undefined;
  return <Tooltip content={renamed ?? title} whenCut={renamed === undefined} variant="wrap"><RenameableTitle
    data-demo-row-title
    name={title}
    {...(renames ? { onRename: (name: string) => handlers.onRenameTitle?.(surface.runId, name) } : {})}
    inputClassName={dsText.title}
    className={cn(dsText.title, "flex min-w-0 overflow-hidden font-medium text-[color:var(--ds-fg)]")}
  >
    <span data-queue-title-head className="min-w-[3ch] shrink-[999] truncate">{parts.head}</span>
    {parts.tail !== "" && <span data-queue-title-tail className="max-w-[70%] shrink-0 truncate whitespace-pre">{parts.tail}</span>}
  </RenameableTitle></Tooltip>;
}

function GroupChevron({ group, title, onToggle }: { group: NonNullable<RowDerived["group"]>; title: string; onToggle?: (key: string) => void }) {
  const open = group.fold !== "folded";
  return <BareButton type="button" data-queue-chevron aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} people in ${title}`} disabled={onToggle === undefined}
    className={cn(dsFocus, "relative -my-0.5 -ml-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-[color:var(--ds-fg-muted)] hover:text-[color:var(--ds-fg)]")}
    onClick={event => {
      event.stopPropagation();
      onToggle?.(group.key);
    }}><ChevronRight aria-hidden strokeWidth={1.75} className={cn("size-3.5 transition-transform motion-reduce:transition-none", open && "rotate-90")} /></BareButton>;
}

const COPIED = /\d{5}/u;

function Fact({ fact, index, last }: { fact: RowFact; index: number; last: boolean }) {
  const copied = COPIED.test(fact.value);
  const lead = factLead(fact);
  return <Tooltip content={lead === fact.label ? undefined : fact.label}><span data-queue-fact className={cn("truncate", last ? "min-w-[3ch]" : "max-w-[60%] shrink-0")}
    onClick={copied ? event => event.stopPropagation() : undefined}>
    <span className="select-none whitespace-pre text-[color:var(--ds-fg-muted)]">
      {index > 0 && <span aria-hidden> · </span>}
      {lead === undefined ? <span className="sr-only">{fact.label}: </span> : `${lead} `}
    </span>
    <span data-queue-fact-value className={cn("select-text", copied && "cursor-text")}>{fact.value}</span>
  </span></Tooltip>;
}

export function RowFacts({ facts }: { facts: readonly RowFact[] }) {
  if (facts.length === 0) return null;
  return <div data-queue-facts className={cn(dsText.meta, "flex min-w-0 overflow-hidden tabular-nums text-[color:var(--ds-fg-secondary)]")}>
    {facts.map((fact, index) => <Fact key={fact.label} fact={fact} index={index} last={index === facts.length - 1} />)}
  </div>;
}

function StartTime({ row: { surface, batch, state: { nowIso } } }: { row: QueueRowProps }) {
  const run = batch ?? surface;
  const untimed = batch === undefined && isTerminalQueueStatus(run.status) && run.endedAt.state === "absent";
  const duration = useServedView(nowIso, now => untimed ? undefined : runTiming(run, now, isTerminalQueueStatus)?.text);
  return <Tooltip content={duration}><time data-queue-time className={cn(dsText.meta, "whitespace-nowrap tabular-nums text-[color:var(--ds-fg-muted)]")}>
    {formatTime(run.startedAt)}
  </time></Tooltip>;
}

export function RowHeading({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { badge, tag } = derived.view;
  return <div className="queue-row-lines relative flex min-h-5 min-w-0 items-center gap-[var(--ds-space-base)]">
    <QueueMark status={badge.status} paused={badge.paused} label={badge.label} />
    <RowTitle row={row} derived={derived} />
    {derived.group !== undefined && <GroupChevron group={derived.group} title={derived.title} onToggle={row.handlers.onToggleWell} />}
    {tag !== undefined && <QueueTag tag={tag} />}
    <div className="queue-row-end ml-auto"><StartTime row={row} /></div>
    <QueueRowActions row={row} derived={derived} />
  </div>;
}

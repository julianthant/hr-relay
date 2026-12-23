import { ChevronRight } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { formatTime } from "../../lib/date-format.js";
import { BareButton, Tooltip } from "../../ds/ui.js";
import { dsFocus, dsText } from "../../ds/theme/tokens.js";
import { RenameableTitle } from "../shared/rename/renameable-title.js";
import { QueueMark } from "./queue-mark.js";
import { queueRowTitleTooltip } from "./queue-model.js";
import { QueueRowActions } from "./queue-row-actions.js";
import { splitRowTitle, type RowTag } from "./queue-row-model.js";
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
    inputClassName={dsText.ui}
    className={cn(dsText.ui, "flex min-w-0 overflow-hidden font-medium text-[color:var(--ds-fg)]")}
  >
    <span data-queue-title-head className="min-w-[3ch] shrink-[999] truncate">{parts.head}</span>
    {parts.tail !== "" && <span data-queue-title-tail className="min-w-0 truncate whitespace-pre">{parts.tail}</span>}
  </RenameableTitle></Tooltip>;
}

function GroupChevron({ group, title, onToggle }: { group: NonNullable<RowDerived["group"]>; title: string; onToggle?: (key: string) => void }) {
  const open = group.fold !== "folded";
  return <BareButton type="button" data-queue-chevron aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} people in ${title}`} disabled={onToggle === undefined}
    className={cn(dsFocus, "relative -ml-1 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm text-[color:var(--ds-fg-muted)] hover:text-[color:var(--ds-fg)]")}
    onClick={event => {
      event.stopPropagation();
      onToggle?.(group.key);
    }}><ChevronRight aria-hidden strokeWidth={1.75} className={cn("size-3.5 transition-transform motion-reduce:transition-none", open && "rotate-90")} /></BareButton>;
}

export function RowHeading({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { badge, tag } = derived.view;
  return <div className="flex min-h-5 min-w-0 items-center gap-[var(--ds-space-base)]">
    <QueueMark status={badge.status} paused={badge.paused} label={badge.label} />
    <RowTitle row={row} derived={derived} />
    {derived.group !== undefined && <GroupChevron group={derived.group} title={derived.title} onToggle={row.handlers.onToggleWell} />}
    {tag !== undefined && <QueueTag tag={tag} />}
    <div className="ml-auto flex shrink-0 items-center gap-[var(--ds-space-snug)]">
      <QueueRowActions row={row} derived={derived} />
      <time data-queue-time className={cn(dsText.meta, "whitespace-nowrap tabular-nums text-[color:var(--ds-fg-muted)]")}>
        {formatTime((row.batch ?? row.surface).startedAt)}
      </time>
    </div>
  </div>;
}

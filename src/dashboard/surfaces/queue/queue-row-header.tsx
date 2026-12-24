import { ChevronRight } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { BareButton, Tooltip } from "../../ds/ui.js";
import { dsFocus, dsText } from "../../ds/theme/tokens.js";
import { RenameableTitle } from "../shared/rename/renameable-title.js";
import { StatusBadge } from "../shared/status/status.js";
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
    className={cn(dsText.title, "flex min-w-0 overflow-hidden font-normal text-[color:var(--ds-fg-list)]")}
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

const FACT_SHRINK = ["shrink", "shrink-[999]", "shrink-[99999]"] as const;
const COPIED = /\d{5}/u;

function Fact({ fact, index }: { fact: RowFact; index: number }) {
  const copied = COPIED.test(fact.value);
  const lead = factLead(fact);
  return <Tooltip content={lead === fact.label ? undefined : fact.label}><span data-queue-fact className={cn("min-w-0 truncate", FACT_SHRINK[index])}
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
  return <div data-queue-facts className={cn(dsText.meta, "flex min-w-0 tabular-nums text-[color:var(--ds-fg-secondary)]")}>
    {facts.map((fact, index) => <Fact key={fact.label} fact={fact} index={index} />)}
  </div>;
}

export function RowHeading({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { badge, tag } = derived.view;
  return <div className="flex min-w-0 items-center gap-[var(--ds-space-base)]">
    <RowTitle row={row} derived={derived} />
    {derived.group !== undefined && <GroupChevron group={derived.group} title={derived.title} onToggle={row.handlers.onToggleWell} />}
    <div data-queue-status className="ml-auto flex shrink-0 items-center gap-[var(--ds-space-snug)]">
      {tag !== undefined && <QueueTag tag={tag} />}
      <StatusBadge {...badge} presentation="queue" />
    </div>
  </div>;
}

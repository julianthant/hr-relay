import { ChevronRight } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { formatTime } from "../../lib/date-format.js";
import { useServedView } from "../../state/served-clock.js";
import { isTerminalQueueStatus } from "../../../models/dashboard/projection.js";
import { runTiming } from "../shared/status/format.js";
import { Tooltip } from "../../ds/ui.js";
import { dsText } from "../../ds/theme/tokens.js";
import { RenameableTitle } from "../shared/rename/renameable-title.js";
import { RunLinks, TitleIconButton } from "./queue-chips.js";
import { QueueMark } from "./queue-mark.js";
import { QueueRowActions } from "./queue-row-actions.js";
import { queueRowTitle, queueRowTitleTooltip } from "./queue-model.js";
import { factLead, linkedRunLinks, openRunName, type RowFact, type RowTag, type RunLink } from "./queue-row-model.js";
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
  const renames = batch === undefined && solo === undefined && handlers.onRenameTitle !== undefined
    && surface.actions.some(action => action.kind === "command" && action.command === "rename");
  const renamed = batch === undefined && solo === undefined ? queueRowTitleTooltip(surface) : undefined;
  return <Tooltip content={renamed ?? title} whenCut={renamed === undefined} variant="wrap"><RenameableTitle
    data-demo-row-title
    name={title}
    {...(renames ? { onRename: (name: string) => handlers.onRenameTitle?.(surface.runId, name) } : {})}
    inputClassName={dsText.title}
    className={cn(dsText.title, "min-w-[3ch] truncate font-medium text-[color:var(--ds-fg)]")}
  >
    {title}
  </RenameableTitle></Tooltip>;
}

function soloLink({ surface, state, handlers, workflowLabelOf }: QueueRowProps, solo: NonNullable<RowDerived["solo"]>): RunLink {
  const person = solo.kind === "run" ? solo.item : undefined;
  const shown = person?.attempts.some(attempt => String(attempt.runId) === state.selectedRunId) === true;
  const child = shown ? undefined : person?.representative;
  const { runId, status } = child ?? surface;
  const what = child === undefined ? queueRowTitle(surface) : `${workflowLabelOf(child.workflowId)} run`;
  return { key: `person:${runId}`, name: openRunName(what, status), onOpen: () => handlers.onSelect(runId) };
}

function rowLinks(row: QueueRowProps, solo: RowDerived["solo"]): readonly RunLink[] {
  const { surface: { linkedRuns, parent }, batch, handlers } = row;
  if (batch !== undefined) return [];
  return [
    ...linkedRunLinks(linkedRuns, handlers.onOpenLinked),
    ...(solo === undefined ? [] : [soloLink(row, solo)]),
    ...(parent === null ? [] : [{ key: `parent:${parent.runId}`, name: openRunName(`parent run ${parent.title}`, parent.status), onOpen: () => handlers.onOpenParent?.(parent) }]),
  ];
}

function GroupChevron({ group, title, onToggle }: { group: NonNullable<RowDerived["group"]>; title: string; onToggle?: (key: string) => void }) {
  const open = group.fold !== "folded";
  return <TitleIconButton data-queue-chevron aria-expanded={open} aria-label={`${open ? "Hide" : "Show"} people in ${title}`} disabled={onToggle === undefined}
    onClick={event => {
      event.stopPropagation();
      onToggle?.(group.key);
    }}><ChevronRight aria-hidden strokeWidth={1.75} className={cn("size-3.5 transition-transform motion-reduce:transition-none", open && "rotate-90")} /></TitleIconButton>;
}

const COPIED = /\d{5}/u;

function hideWhenCut(fact: HTMLElement | null) {
  const line = fact?.parentElement;
  if (!fact || !line) return undefined;
  const observer = new ResizeObserver(() => {
    fact.toggleAttribute("data-cut", fact.getBoundingClientRect().top + 1 > line.getBoundingClientRect().bottom);
  });
  observer.observe(line);
  observer.observe(fact);
  return () => observer.disconnect();
}

function Fact({ fact, index }: { fact: RowFact; index: number }) {
  const copied = COPIED.test(fact.value);
  const lead = factLead(fact);
  return <span data-queue-fact ref={index > 0 ? hideWhenCut : undefined} className="max-w-full truncate data-cut:invisible" onClick={copied ? event => event.stopPropagation() : undefined}>
    <span className="select-none whitespace-pre text-[color:var(--ds-fg-muted)]">
      {index > 0 && <span aria-hidden> · </span>}
      {lead === undefined ? <span className="sr-only">{fact.label}: </span> : `${lead} `}
    </span>
    <span data-queue-fact-value className={cn("select-text", copied && "cursor-text")}>{fact.value}</span>
  </span>;
}

export function RowFacts({ facts }: { facts: readonly RowFact[] }) {
  if (facts.length === 0) return null;
  const all = facts.map(({ label, value }) => `${label}: ${value}`).join(" · ");
  return <Tooltip content={all} variant="wrap">
    <div data-queue-facts className={cn(dsText.meta, "flex h-[1lh] min-w-0 flex-wrap overflow-hidden tabular-nums text-[color:var(--ds-fg-secondary)]")}>
      {facts.map((fact, index) => <Fact key={`${fact.label} in ${all}`} fact={fact} index={index} />)}
    </div>
  </Tooltip>;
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
    <RunLinks links={rowLinks(row, derived.solo)} />
    {derived.group !== undefined && <GroupChevron group={derived.group} title={derived.title} onToggle={row.handlers.onToggleWell} />}
    {tag !== undefined && <QueueTag tag={tag} />}
    <div className="queue-row-end ml-auto"><StartTime row={row} /></div>
    <QueueRowActions row={row} derived={derived} />
  </div>;
}

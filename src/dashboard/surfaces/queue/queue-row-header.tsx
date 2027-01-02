import { Fragment } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { formatTime, formatTimeWithSeconds } from "../../lib/date-format.js";
import { useServedView } from "../../state/served-clock.js";
import { isTerminalQueueStatus } from "../../../models/dashboard/projection.js";
import { runTiming } from "../shared/status/format.js";
import { Tooltip } from "../../ds/ui.js";
import { dsText } from "../../ds/theme/tokens.js";
import { RenameableTitle } from "../shared/rename/renameable-title.js";
import { RunLinks, TitleIconButton } from "./queue-chips.js";
import { memberAttempt } from "./queue-items-model.js";
import { QueueMark } from "./queue-mark.js";
import { QueueRowActions } from "./queue-row-actions.js";
import { queueRowTitle, queueRowTitleTooltip } from "./queue-model.js";
import { factLead, factsText, linkedRunLinks, markTiming, openRunName, type RowFact, type RowTag, type RunLink } from "./queue-row-model.js";
import type { QueueRowProps, RowDerived } from "./queue-row.js";

function QueueTag({ tag }: { tag: RowTag }) {
  return <Tooltip content={tag.title} variant="wrap"><span data-queue-labels
    className={cn(dsText.meta, tag.label === "Dry run" && "uppercase",
      "inline-flex h-5 shrink-0 items-center rounded-md border border-[color:var(--ds-border)] px-1.5 text-[color:var(--ds-fg-secondary)]")}>
    {tag.label}
  </span></Tooltip>;
}

function RowTitle({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { surface, batch, handlers } = row;
  const { title, solo } = derived;
  const renames = batch === undefined && solo === undefined && handlers.onRenameTitle !== undefined
    && surface.actions.some(action => action.kind === "command" && action.command === "rename");
  const tooltip = solo === undefined && batch === undefined ? queueRowTitleTooltip(surface)
    : derived.damage === "" ? undefined : `${title} · ${derived.damage}`;
  return <Tooltip content={tooltip ?? title} whenCut={tooltip === undefined} variant="wrap"><RenameableTitle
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
  const target = person === undefined ? undefined : memberAttempt(person);
  const shown = target?.needsSaveAnswer ? target.runId === state.selectedRunId
    : person?.attempts.some(attempt => String(attempt.runId) === state.selectedRunId) === true;
  const child = shown ? undefined : target;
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

function showWhatFits(line: HTMLElement, facts: readonly HTMLElement[]) {
  const room = line.getBoundingClientRect().width + 1;
  let used = 0;
  let shown = 0;
  const parts = facts.map(fact => {
    const separator = fact.previousElementSibling;
    const start = shown === 0 ? 0 : used + (separator?.getBoundingClientRect().width ?? 0);
    const end = start + fact.getBoundingClientRect().width;
    const fits = end <= room;
    const joined = fits && shown > 0;
    if (fits) {
      used = end;
      shown += 1;
    }
    return { fact, separator, fits, joined };
  });
  for (const { fact, separator, fits, joined } of parts) {
    fact.toggleAttribute("data-cut", !fits);
    separator?.toggleAttribute("data-cut", !joined);
  }
  line.toggleAttribute("data-empty", shown === 0);
}

function fitFacts(first: HTMLElement | null) {
  const line = first?.parentElement;
  if (!line) return undefined;
  const facts = [...line.querySelectorAll<HTMLElement>("[data-queue-fact]")];
  const observer = new ResizeObserver(() => showWhatFits(line, facts));
  for (const part of [line, ...facts]) observer.observe(part);
  return () => observer.disconnect();
}

const PART = "shrink-0 whitespace-pre data-cut:invisible data-cut:absolute";

function Fact({ fact, first }: { fact: RowFact; first: boolean }) {
  const copied = COPIED.test(fact.value);
  const lead = factLead(fact);
  return <span data-queue-fact ref={first ? fitFacts : undefined} className={PART} onClick={copied ? event => event.stopPropagation() : undefined}>
    <span className="select-none text-[color:var(--ds-fg-muted)]">{lead === undefined ? <span className="sr-only">{fact.label}: </span> : `${lead} `}</span>
    <span data-queue-fact-value className={cn("select-text", copied && "cursor-text")}>{fact.value}</span>
  </span>;
}

export function RowFacts({ facts }: { facts: readonly RowFact[] }) {
  if (facts.length === 0) return null;
  const all = factsText(facts);
  return <Tooltip content={all} variant="wrap">
    <div data-queue-facts className={cn(dsText.meta, "relative flex h-[1lh] min-w-0 items-start overflow-hidden tabular-nums text-[color:var(--ds-fg-secondary)]",
      "data-empty:invisible data-empty:mb-[calc(-1*(1lh+var(--ds-space-tight)))]")}>
      {facts.map((fact, index) => <Fragment key={`${fact.label} in ${all}`}>
        {index > 0 && <span aria-hidden className={cn(PART, "select-none text-[color:var(--ds-fg-muted)]")}> · </span>}
        <Fact fact={fact} first={index === 0} />
      </Fragment>)}
    </div>
  </Tooltip>;
}

function StateMark({ row: { surface, batch, itemGroup, state: { nowIso } }, badge }: { row: QueueRowProps; badge: RowDerived["view"]["badge"] }) {
  const run = batch ?? itemGroup?.representative ?? surface;
  const ended = run.endedAt.state === "present";
  const unmeasured = !ended && isTerminalQueueStatus(run.status);
  const timing = useServedView(nowIso, now => {
    const duration = runTiming(run, now, isTerminalQueueStatus)?.text;
    if (unmeasured) return batch === undefined || duration === undefined ? undefined : `, ${duration}`;
    return markTiming(badge, ended, duration);
  });
  return <QueueMark status={badge.status} paused={badge.paused} label={badge.label} timing={timing} />;
}

function StartTime({ row: { surface, batch } }: { row: QueueRowProps }) {
  const run = batch ?? surface;
  const label = run.status === "queued" || (batch === undefined && surface.failedLaunch) ? "Added" : "Started";
  return <Tooltip content={`${label} ${formatTimeWithSeconds(run.startedAt)}`}>
    <time data-queue-time className={cn(dsText.meta, "whitespace-nowrap tabular-nums text-[color:var(--ds-fg-muted)]")}>
      {formatTime(run.startedAt)}
    </time>
  </Tooltip>;
}

export function RowHeading({ row, derived }: { row: QueueRowProps; derived: RowDerived }) {
  const { badge, tag } = derived.view;
  return <div className="queue-row-lines relative flex min-h-5 min-w-0 items-center gap-[var(--ds-space-base)]">
    <StateMark row={row} badge={badge} />
    <RowTitle row={row} derived={derived} />
    <RunLinks links={rowLinks(row, derived.solo)} />
    {derived.group !== undefined && <GroupChevron group={derived.group} title={derived.title} onToggle={row.handlers.onToggleWell} />}
    {tag !== undefined && <QueueTag tag={tag} />}
    <div className="queue-row-end ml-auto"><StartTime row={row} /></div>
    <QueueRowActions row={row} derived={derived} />
  </div>;
}

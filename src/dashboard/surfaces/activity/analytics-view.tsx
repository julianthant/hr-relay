import { ArrowUpRight, ChevronDown } from "lucide-react";
import { Fragment, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import {
  BodySection, Button, DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator,
  DropdownMenuTrigger, DelayedSpinner, PageHeading, StatusDot, Table, TableDetails, TableOpener, TBody, TD, TH, THead, Tooltip, TR, type DsStatus,
} from "../../ds/ui.js";
import { DS_STATUS } from "../../ds/primitives/status-model.js";
import { dsIcon, dsText } from "../../ds/theme/tokens.js";
import { DateRangeChoice, DateRangeProblem } from "../shared/date-range-choice.js";
import { customDatesProblem, useDateRangeChoice } from "../shared/date-range-choice-model.js";
import { ChartHeading, SmallLine, StackedBars, type ChartDay } from "./analytics-charts.js";
import { isActivityCalendarDate, type ActivityDateRange } from "./activity-model.js";
import {
  analyticsBuckets, analyticsClock, analyticsPeriodLabel, bucketCounts, finished, rowTypicalSeconds, shiftDate,
  type AnalyticsBucket, type AnalyticsData, type AnalyticsWorkflow,
} from "./analytics-model.js";

const PRESET_DAYS = [7, 30, 90] as const;
const presetRanges = (today: string) => PRESET_DAYS.map(days => ({ label: `Last ${days} days`, from: shiftDate(today, 1 - days), to: today }));
function periodProblem(dates: ActivityDateRange, today: string) {
  const problem = customDatesProblem(dates, today);
  if (problem) return problem;
  if (!isActivityCalendarDate(dates.from) || !isActivityCalendarDate(dates.to)) return "Choose a valid date range";
  return dates.from > dates.to ? "Start is after End" : undefined;
}
const OUTCOMES: readonly { key: "done" | "failed" | "attention"; label: string; status: DsStatus; color: string }[] = [
  { key: "done", label: "Done", status: "verifiedDone", color: "var(--ds-status-verified-done-mark)" },
  { key: "failed", label: "Failed", status: "failed", color: "var(--ds-status-failed-mark)" },
  { key: "attention", label: "Needs attention", status: "parked", color: "var(--ds-status-parked-mark)" },
];
const share = (count: number, total: number) => total === 0 ? "—" : `${Math.round(count / total * 100)}%`;

function ReadingSpinner({ reading }: { reading: boolean }) {
  return <span aria-hidden data-analytics-reading={reading ? "" : undefined} className="inline-flex size-4 items-center justify-center">{reading && <DelayedSpinner />}</span>;
}

function WorkflowMenu({ workflow, workflows, onWorkflow, menuRef }: {
  workflow: string; workflows: readonly AnalyticsWorkflow[]; onWorkflow: (id: string) => void; menuRef?: Ref<HTMLDivElement>;
}) {
  const selected = workflow === "all" ? "All workflows" : workflows.find(row => row.id === workflow)?.label;
  const triggerLabel = <Tooltip content={selected} whenCut variant="wrap"><span className="truncate">{selected}</span></Tooltip>;
  const workflowOptions = workflows.map(row => <DropdownMenuRadioItem closeOnClick key={row.id} value={row.id}>{row.label}</DropdownMenuRadioItem>);
  const chevron = <ChevronDown aria-hidden className="size-3.5" />;
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><Button variant="outline" className="ds-menu-trigger max-w-[220px]" iconAfter={chevron}>
      {triggerLabel}
    </Button></DropdownMenuTrigger>
    <DropdownMenuContent ref={menuRef} align="end" className="min-w-[var(--anchor-width)]"><DropdownMenuRadioGroup value={workflow} onValueChange={onWorkflow}>
      <DropdownMenuRadioItem closeOnClick value="all">All workflows</DropdownMenuRadioItem><DropdownMenuSeparator />
      {workflowOptions}
    </DropdownMenuRadioGroup></DropdownMenuContent>
  </DropdownMenu>;
}

export function AnalyticsToolbar({ range, shown = range, reading = false, today, onRange, workflows, workflow, onWorkflow, exportButton, toolbarFocus }: {
  range: ActivityDateRange; today: string;
  shown?: ActivityDateRange; reading?: boolean; onRange: (range: ActivityDateRange) => void;
  workflows: readonly AnalyticsWorkflow[];
  workflow: string;
  onWorkflow: (id: string) => void;
  exportButton: ReactNode;
  toolbarFocus?: { row: Ref<HTMLDivElement>; menu: Ref<HTMLDivElement> };
}) {
  const dates = useDateRangeChoice({ range, today, shortcuts: presetRanges(today), problemOf: periodProblem, onRange });
  const { finished } = dates;
  const period = isActivityCalendarDate(shown.from) && isActivityCalendarDate(shown.to) && shown.from <= shown.to
    && <span data-analytics-period className="text-section font-medium tabular-nums">{analyticsPeriodLabel(shown)}</span>;
  return <>
    <PageHeading title="Analytics" actions={exportButton} />
    <div ref={toolbarFocus?.row} className="ds-toolbar-row flex flex-wrap items-end gap-x-3 gap-y-2">
      <DateRangeChoice dates={dates} />
      <span className="ml-auto flex items-center gap-2">
        <WorkflowMenu workflow={workflow} workflows={workflows} onWorkflow={onWorkflow} menuRef={toolbarFocus?.menu} />
      </span>
      <DateRangeProblem dates={dates} problem={periodProblem(finished, finished.day)} />
      <div className="mt-4 flex basis-full items-center gap-2">
        {period}
        <ReadingSpinner reading={reading} />
      </div>
    </div>
  </>;
}

const unavailableActionClass = "aria-disabled:pointer-events-none aria-disabled:opacity-45";

function preventRunActivation(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.key === "Enter" || event.key === " ") event.preventDefault();
}

function Figure({ label, status, value, note, onOpen, locked = false }: { label: string; status?: DsStatus; value: string; note?: string; onOpen?: () => void; locked?: boolean }) {
  const number = <span className={`${dsText.section} tabular-nums text-ui-primary`}>{value}</span>;
  const mark = <span aria-hidden className="pointer-events-none absolute left-0 top-0 flex h-10 w-1 rounded-full">
    {status ? <StatusDot status={status} className={`h-full w-full border-0 ${DS_STATUS[status].dot}`} />
      : <span className="w-full rounded-full bg-ui-muted" />}
  </span>;
  const displayValue = onOpen ? <button type="button" aria-label={`Open ${label.toLowerCase()} runs`} aria-disabled={locked || undefined}
      className={`cursor-pointer rounded-sm border-0 bg-transparent p-0 underline-offset-4 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--ds-accent)] ${unavailableActionClass}`}
      onKeyDown={locked ? preventRunActivation : undefined} onClick={locked ? undefined : onOpen}>{number}</button> : number;
  return <div className="relative min-w-0 pl-3.5">
    <dt className="text-control text-ui-secondary">{mark}{label}</dt>
    <dd className="m-0 flex flex-wrap items-baseline gap-x-2">
      {displayValue}
      {note && <span className="text-control tabular-nums text-ui-secondary">{note}</span>}
    </dd>
  </div>;
}

type OpenRuns = (metric: "completed" | "failed" | "outstanding", workflowId?: string) => void;
type OpenRunsState = "current" | "unavailable" | "held-period";
type WorkflowDetail = Readonly<{ label: string; values: readonly (readonly [string, string])[] }>;

function workflowDetails(row: AnalyticsWorkflow): readonly WorkflowDetail[] {
  const runs = finished(row);
  return [
    { label: "Runs", values: OUTCOMES.map(outcome => [outcome.label, `${row[outcome.key]} · ${share(row[outcome.key], runs)}`] as const) },
    ...(row.failedAt.length === 0 ? [] : [{ label: "Failed at", values: row.failedAt.map(step => [step.label, String(step.runs)] as const) }]),
  ];
}

function WorkflowDetails({ row, onOpenRuns, openRunsState }: Readonly<{ row: AnalyticsWorkflow; onOpenRuns?: OpenRuns; openRunsState: OpenRunsState }>) {
  const details = workflowDetails(row);
  const unavailable = openRunsState === "unavailable";
  const detailRows = details.map(detail => {
    const values = detail.values.map(([name, figure]) => <Fragment key={name}>
      <dt className="[overflow-wrap:anywhere]">{name}</dt>
      <dd className="m-0 text-right tabular-nums">{figure}</dd>
    </Fragment>);
    return <div key={detail.label} className="grid grid-cols-[minmax(5rem,1fr)_minmax(0,4fr)] gap-4">
      <span className="text-ui-secondary">{detail.label}</span>
      <dl aria-label={detail.label} className="m-0 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2">{values}</dl>
    </div>;
  });
  const openIcon = <ArrowUpRight aria-hidden className={dsIcon.md} />;
  const openButton = onOpenRuns && <Button variant="ghost" size="sm" className={`ml-2 mt-3 ${unavailableActionClass}`} disabled={openRunsState === "held-period"}
    aria-disabled={unavailable || undefined} iconAfter={openIcon}
    onKeyDown={unavailable ? preventRunActivation : undefined}
    onClick={openRunsState === "current" ? () => onOpenRuns(row.failed ? "failed" : "completed", row.id) : undefined}>Open runs</Button>;
  return <TableDetails columns={6}>
    <div className="grid w-2/3 min-w-[min(100%,24rem)] gap-3 pl-4 text-control">{detailRows}</div>
    {openButton}
  </TableDetails>;
}

function WorkflowRow({ row, isOpen, onToggle, onOpenRuns, openRunsState }: Readonly<{
  row: AnalyticsWorkflow; isOpen: boolean; onToggle: (id: string) => void; onOpenRuns?: OpenRuns; openRunsState: OpenRunsState;
}>) {
  const runs = finished(row);
  return <>
    <TR interactive open={isOpen} onClick={() => onToggle(row.id)}>
      <TableOpener label={`${isOpen ? "Hide" : "Show"} ${row.label} details`} open={isOpen} onToggle={() => onToggle(row.id)} />
      <TD className="[overflow-wrap:anywhere]">{row.label}</TD>
      <TD align="right">{runs}</TD>
      <TD align="right">{share(row.done, runs)}</TD>
      <TD align="right" tone={row.failed ? undefined : "quiet"}>{row.failed}</TD>
      <TD align="right" tone={row.attention ? undefined : "quiet"}>{row.attention}</TD>
      <TD align="right">{analyticsClock(rowTypicalSeconds(row))}</TD>
    </TR>
    {isOpen && <WorkflowDetails row={row} onOpenRuns={onOpenRuns} openRunsState={openRunsState} />}
  </>;
}

function WorkflowTable({ rows, open, toggle, onOpenRuns, openRunsState }: Readonly<{
  rows: readonly AnalyticsWorkflow[]; open: ReadonlySet<string>; toggle: (id: string) => void; onOpenRuns?: OpenRuns; openRunsState: OpenRunsState;
}>) {
  const detailsLabel = <span className="sr-only">Details</span>;
  const workflowRows = rows.map(row => <WorkflowRow key={row.id} row={row} isOpen={open.has(row.id)} onToggle={toggle} onOpenRuns={onOpenRuns} openRunsState={openRunsState} />);
  return <Table label="Workflows" on="page" layout="fixed" opens className="analytics-workflows">
    <colgroup><col className="w-9" /><col /><col className="w-[72px]" /><col className="w-[72px]" /><col className="w-[72px]" />
      <col className="w-[140px]" /><col className="w-[124px]" /></colgroup>
    <THead><TR>
      <TH className="ds-table-mark">{detailsLabel}</TH>
      <TH>Workflow</TH><TH align="right">Runs</TH><TH align="right">Done</TH><TH align="right">Failed</TH>
      <TH align="right">Needs attention</TH><TH align="right">Typical time</TH>
    </TR></THead>
    <TBody>{workflowRows}</TBody>
  </Table>;
}

const noun = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

function AssistantCharts({ data, buckets, days }: Readonly<{ data: AnalyticsData; buckets: readonly AnalyticsBucket[]; days: readonly ChartDay[] }>) {
  const messages = bucketCounts(buckets, data.assistant.messages), proposed = bucketCounts(buckets, data.assistant.actions.map(row => ({ date: row.date, count: row.proposed })));
  const messageTotal = messages.reduce((n, value) => n + value, 0), proposedTotal = proposed.reduce((n, value) => n + value, 0);
  if (messageTotal + proposedTotal === 0) return <p className="m-0 text-body text-ui-secondary">No assistant use in this period</p>;
  const step = buckets[0].step;
  const unit = step === 1 ? "Day" : step === 7 ? "Week" : "Period";
  const smallDays = step === 1 && days.length <= 7 ? days.map(day => ({ ...day, label: day.label.split(" ")[0] ?? day.label })) : days;
  const messagesHeader = <ChartHeading label="Messages" value={String(messageTotal)} />;
  const proposedHeader = <ChartHeading label="Proposed actions" value={String(proposedTotal)} />;
  return <div className="grid grid-cols-2 gap-10">
    <SmallLine label="Messages" unit={unit} name="Messages" days={smallDays} values={messages} summary={index => noun(messages[index] ?? 0, "message", "messages")} header={messagesHeader} />
    <SmallLine label="Proposed actions" unit={unit} name="Proposed" days={smallDays} values={proposed} summary={index => noun(proposed[index] ?? 0, "action", "actions")} header={proposedHeader} />
  </div>;
}

export function AnalyticsSections({ data, range, workflow, onOpenRuns, openRunsState }: {
  data: AnalyticsData; range: ActivityDateRange; workflow: string;
  onOpenRuns?: OpenRuns;
  openRunsState: OpenRunsState;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) => setOpen(current => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const shown = data.workflows.filter(row => workflow === "all" || row.id === workflow);
  const active = shown.filter(row => finished(row) > 0);
  const buckets = analyticsBuckets(range, shown);
  const totals = { done: shown.reduce((n, r) => n + r.done, 0), failed: shown.reduce((n, r) => n + r.failed, 0), attention: shown.reduce((n, r) => n + r.attention, 0) };
  const total = finished(totals);
  const days = buckets.map(bucket => ({ label: bucket.label, date: bucket.date }));
  const series = OUTCOMES.map(outcome => ({ id: outcome.key, label: outcome.label, status: outcome.status, color: outcome.color, values: buckets.map(bucket => bucket[outcome.key]) }));
  const typical = workflow === "all" ? (total === 0 ? null : data.typicalSeconds) : shown[0] ? rowTypicalSeconds(shown[0]) : null;
  const opens = (metric: "failed" | "outstanding", id?: string) => onOpenRuns && openRunsState !== "held-period" ? () => onOpenRuns(metric, id) : undefined;
  const locked = openRunsState === "unavailable";
  const scope = workflow === "all" ? undefined : workflow;
  const legend = <dl className="analytics-legend m-0 mt-8 grid grid-cols-3 gap-x-4 gap-y-3">
    <Figure label="Runs" value={String(total)} />
    <Figure label="Done" status="verifiedDone" value={String(totals.done)} note={share(totals.done, total)} />
    <Figure label="Failed" status="failed" value={String(totals.failed)} note={share(totals.failed, total)}
      onOpen={totals.failed ? opens("failed", scope) : undefined} locked={locked} />
    <Figure label="Needs attention" status="parked" value={String(totals.attention)} note={share(totals.attention, total)}
      onOpen={totals.attention ? opens("outstanding", scope) : undefined} locked={locked} />
    <Figure label="Typical time" value={analyticsClock(typical)} />
  </dl>;
  const workflowContent = active.length === 0 ? <p className="m-0 text-body text-ui-secondary">No finished runs in this period</p> :
    <WorkflowTable rows={active} open={open} toggle={toggle} onOpenRuns={onOpenRuns} openRunsState={openRunsState} />;
  return <div className="analytics-sections grid min-w-0 gap-9">
    <section aria-label="Runs" className="min-w-0">
      <StackedBars label="Runs per day" days={days} series={series} unit={["run", "runs"]}
        footer={legend} />
    </section>
    <BodySection title="Workflows" className="min-w-0">
      {workflowContent}
    </BodySection>
    <BodySection title="Assistant" className="min-w-0">
      <AssistantCharts data={data} buckets={buckets} days={days} />
    </BodySection>
  </div>;
}

import { ArrowUpRight, ChevronDown } from "lucide-react";
import { Fragment, useState, type CSSProperties, type KeyboardEvent, type Ref } from "react";
import {
  SegmentedChoice, Button, DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator,
  DropdownMenuTrigger, DelayedSpinner, StatusDot, Table, TableDetails, TableOpener, TBody, TD, TH, THead, TR, Tooltip, type DsStatus,
} from "../../ds/ui.js";
import { dsIcon, dsText } from "../../ds/theme/tokens.js";
import { DateRangeFields, DateRangeProblem } from "../shared/date-range-choice.js";
import { customDatesProblem, useDateRangeChoice } from "../shared/date-range-choice-model.js";
import { ChartHeading, SmallLine, StackedBars } from "./analytics-charts.js";
import { isActivityCalendarDate, type ActivityDateRange } from "./activity-model.js";
import {
  analyticsBuckets, analyticsClock, analyticsPeriodLabel, bucketCounts, finished, inspectedTime, rowTypicalSeconds, shiftDate,
  type AnalyticsData, type AnalyticsWorkflow, type RunsInspection,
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

function WorkflowMenu({ workflow, workflows, onWorkflow, menuRef }: {
  workflow: string; workflows: readonly AnalyticsWorkflow[]; onWorkflow: (id: string) => void; menuRef?: Ref<HTMLDivElement>;
}) {
  const selected = workflow === "all" ? "All workflows" : workflows.find(row => row.id === workflow)?.label;
  const triggerLabel = <Tooltip content={selected} whenCut variant="wrap"><span className="truncate">{selected}</span></Tooltip>;
  const workflowOptions = workflows.map(row => <DropdownMenuRadioItem closeOnClick key={row.id} value={row.id}>{row.label}</DropdownMenuRadioItem>);
  const chevron = <ChevronDown aria-hidden className="size-3.5" />;
  return <DropdownMenu>
    <DropdownMenuTrigger asChild><Button variant="outline" size="sm" className="ds-menu-trigger max-w-[220px]" iconAfter={chevron}>
      {triggerLabel}
    </Button></DropdownMenuTrigger>
    <DropdownMenuContent ref={menuRef} align="end" className="min-w-[var(--anchor-width)]"><DropdownMenuRadioGroup value={workflow} onValueChange={onWorkflow}>
      <DropdownMenuRadioItem closeOnClick value="all">All workflows</DropdownMenuRadioItem><DropdownMenuSeparator />
      {workflowOptions}
    </DropdownMenuRadioGroup></DropdownMenuContent>
  </DropdownMenu>;
}

function PeriodMenu({ dates, interval, inspected }: { dates: ReturnType<typeof useDateRangeChoice>; interval: string | null; inspected?: string }) {
  const shown = inspected ?? interval;
  const label = shown ? `${shown} · ${dates.value} Dates` : "Custom date Dates";
  return <div className="flex">
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button variant="ghost" size="sm" className="h-6 gap-1 border-0 px-0 text-ui-secondary" aria-label={label}
        aria-description={inspected && interval ? `Selected period: ${interval}` : undefined}
        iconAfter={<ChevronDown aria-hidden className="size-3.5" />}>
        {shown ? <span data-analytics-period>{shown}</span> : "Custom date"}
      </Button></DropdownMenuTrigger>
      <DropdownMenuContent align="start" aria-label="Dates">
        <DropdownMenuRadioGroup value={dates.value} onValueChange={dates.choose}>
          {dates.options.map(option => <DropdownMenuRadioItem closeOnClick key={option.value} value={option.value} aria-label={option.label}>{option.label}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}

export function AnalyticsToolbar({ section, period, shown, reading, workflows, workflow, onWorkflow, toolbarFocus, inspected }: {
  section: string; period: { range: ActivityDateRange; today: string; onRange: (range: ActivityDateRange) => void };
  shown: ActivityDateRange; reading: boolean; inspected?: string;
  workflows: readonly AnalyticsWorkflow[]; workflow: string; onWorkflow: (id: string) => void;
  toolbarFocus?: { row: Ref<HTMLDivElement>; menu: Ref<HTMLDivElement> };
}) {
  const { range, today, onRange } = period;
  const dates = useDateRangeChoice({ range, today, shortcuts: presetRanges(today), problemOf: periodProblem, onRange });
  const interval = isActivityCalendarDate(shown.from) && isActivityCalendarDate(shown.to) && shown.from <= shown.to ? analyticsPeriodLabel(shown) : null;
  const short = dates.options.slice(0, 2).map(({ value }, index) => ({ value, label: index === 0 ? "7d" : "30d" }));
  const controls = <div className="analytics-controls flex min-w-0 flex-wrap items-end gap-2">
    <div className="analytics-period flex shrink-0 items-center rounded-lg bg-ui-fill">
      <SegmentedChoice hideLabel label={`${section} period`} value={dates.value ?? ""} options={short} onChange={dates.choose} />
    </div>
    {section !== "Assistant" && <WorkflowMenu workflow={workflow} workflows={workflows} onWorkflow={onWorkflow} menuRef={toolbarFocus?.menu} />}
    <DateRangeFields dates={dates} />
  </div>;
  return <div ref={toolbarFocus?.row} className="ds-toolbar-row grid min-w-0 gap-3">
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-ui-stroke pb-3">
      <div className="grid min-w-[min(15rem,100%)]">
        <h2 className={`m-0 ${dsText.section} font-medium text-ui-primary`}>{section === "Runs" ? "Run history" : section}</h2>
        <div className="flex items-center gap-2 text-control tabular-nums text-ui-secondary">
          <PeriodMenu dates={dates} interval={interval} inspected={inspected} />
          <span aria-hidden data-analytics-reading={reading ? "" : undefined} className="inline-flex size-4 items-center justify-center">{reading && <DelayedSpinner />}</span>
        </div>
      </div>
      {controls}
    </header>
    <DateRangeProblem dates={dates} problem={periodProblem(dates.finished, dates.finished.day)} />
  </div>;
}

const unavailableActionClass = "aria-disabled:pointer-events-none aria-disabled:opacity-45";

function preventRunActivation(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.key === "Enter" || event.key === " ") event.preventDefault();
}
function Figure({ label, status, value, note, onOpen, locked = false, inspecting }: {
  label: string; status?: DsStatus; value: string; note?: string; onOpen?: () => void; locked?: boolean; inspecting?: boolean }) {
  const number = <span className={`${dsText.display} tabular-nums text-ui-primary`}>{value}</span>;
  return <div className="min-w-0">
    <dt className="flex items-center gap-2 text-body text-ui-secondary">{status && <span aria-hidden className="pointer-events-none flex shrink-0"><StatusDot status={status} /></span>}{label}</dt>
    <dd className="m-0 flex flex-wrap items-baseline gap-x-2">
      {onOpen ? <button type="button" aria-label={`Open ${label.toLowerCase()} runs`} aria-disabled={locked || undefined}
        aria-description={inspecting ? "Opens runs for the selected period." : undefined}
        className={`cursor-pointer rounded-sm border-0 bg-transparent p-0 underline-offset-4 outline-none hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--ds-accent)] ${unavailableActionClass}`}
        onKeyDown={locked ? preventRunActivation : undefined} onClick={locked ? undefined : onOpen}>{number}</button> : number}
      {note && <span className="truncate text-body tabular-nums text-ui-muted">{note}</span>}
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
  const cols = Math.max(...details.map(detail => detail.values.length));
  const unavailable = openRunsState === "unavailable";
  return <TableDetails columns={6}>
    <dl className="ds-usage-details" style={{ "--usage-cols": cols + 1 } as CSSProperties}>
      {details.map(detail => <Fragment key={detail.label}>
        <dt>{detail.label}</dt>
        {detail.values.map(([name, figure]) => <dd key={name}>{name} <span className="tabular-nums">{figure}</span></dd>)}
        {Array.from({ length: cols - detail.values.length }, (_, index) => <dd key={index} aria-hidden />)}
      </Fragment>)}
    </dl>
    {onOpenRuns && <Button variant="ghost" size="sm" className={`-ml-2 mt-3 ${unavailableActionClass}`} disabled={openRunsState === "held-period"}
      aria-disabled={unavailable || undefined} iconAfter={<ArrowUpRight aria-hidden className={dsIcon.md} />}
      onKeyDown={unavailable ? preventRunActivation : undefined}
      onClick={openRunsState === "current" ? () => onOpenRuns(row.failed ? "failed" : "completed", row.id) : undefined}>Open runs</Button>}
  </TableDetails>;
}

function WorkflowRow({ row, isOpen, onToggle, onOpenRuns, openRunsState }: Readonly<{
  row: AnalyticsWorkflow; isOpen: boolean; onToggle: (id: string) => void; onOpenRuns?: OpenRuns; openRunsState: OpenRunsState;
}>) {
  const runs = finished(row);
  return <>
    <TR interactive open={isOpen} onClick={() => onToggle(row.id)}>
      <TableOpener label={`${isOpen ? "Hide" : "Show"} ${row.label} details`} open={isOpen} onToggle={() => onToggle(row.id)} />
      <TD className="font-medium">{row.label}</TD><TD align="right">{runs}</TD>
      <TD><span aria-hidden className="flex h-[18px] items-center gap-0.5">
        {OUTCOMES.map(outcome => row[outcome.key] > 0 && <span key={outcome.key} className="h-1.5 min-w-1 rounded-full"
          style={{ flexGrow: row[outcome.key], flexBasis: 0, background: outcome.color }} />)}
      </span></TD>
      <TD align="right">{share(row.done, runs)}</TD><TD align="right" tone={row.failed ? undefined : "quiet"} className={row.failed ? "text-ui-danger" : undefined}>{row.failed}</TD><TD align="right">{analyticsClock(rowTypicalSeconds(row))}</TD>
    </TR>
    {isOpen && <WorkflowDetails row={row} onOpenRuns={onOpenRuns} openRunsState={openRunsState} />}
  </>;
}

function WorkflowTable({ rows, open, toggle, onOpenRuns, openRunsState }: Readonly<{
  rows: readonly AnalyticsWorkflow[]; open: ReadonlySet<string>; toggle: (id: string) => void; onOpenRuns?: OpenRuns; openRunsState: OpenRunsState;
}>) {
  return <Table label="Workflows" on="page" layout="fixed" opens>
    <colgroup><col className="w-9" /><col /><col className="w-[72px]" /><col className="w-[180px]" /><col className="w-[72px]" /><col className="w-[72px]" /><col className="w-[124px]" /></colgroup>
    <THead><TR>
      <TH className="ds-table-mark"><span className="sr-only">Details</span></TH>
      <TH>Workflow</TH><TH align="right">Runs</TH><TH>Result</TH><TH align="right">Done</TH><TH align="right">Failed</TH><TH align="right">Typical time</TH>
    </TR></THead>
    <TBody>{rows.map(row => <WorkflowRow key={row.id} row={row} isOpen={open.has(row.id)} onToggle={toggle} onOpenRuns={onOpenRuns} openRunsState={openRunsState} />)}</TBody>
  </Table>;
}

const noun = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function AssistantCharts({ assistant, range }: { assistant: AnalyticsData["assistant"]; range: ActivityDateRange }) {
  const buckets = analyticsBuckets(range, []);
  const days = buckets.map(bucket => ({ label: bucket.label, date: bucket.date }));
  const messages = bucketCounts(buckets, assistant.messages), proposed = bucketCounts(buckets, assistant.actions.map(row => ({ date: row.date, count: row.proposed })));
  const messageTotal = messages.reduce((n, value) => n + value, 0), proposedTotal = proposed.reduce((n, value) => n + value, 0);
  const smallDays = days.length <= 7 ? days.map(day => ({ ...day, label: day.label.split(" ")[0] ?? day.label })) : days;
  if (messageTotal + proposedTotal === 0) return <p className="m-0 text-body text-ui-secondary">No assistant use in this period</p>;
  return <div className="grid grid-cols-2 gap-3">
    <SmallLine label="Messages per day" name="Messages" days={smallDays} values={messages} summary={index => noun(messages[index] ?? 0, "message", "messages")} header={<ChartHeading label="Messages" value={String(messageTotal)} />} />
    <SmallLine label="Proposed actions per day" name="Proposed" days={smallDays} values={proposed} summary={index => noun(proposed[index] ?? 0, "action", "actions")} header={<ChartHeading label="Proposed actions" value={String(proposedTotal)} />} />
  </div>;
}

export function AnalyticsWorkflows({ data, workflow, onOpenRuns, openRunsState }: {
  data: AnalyticsData; workflow: string; onOpenRuns?: OpenRuns; openRunsState: OpenRunsState;
}) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) => setOpen(current => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const active = data.workflows.filter(row => (workflow === "all" || row.id === workflow) && finished(row) > 0);
  if (active.length === 0) return <p className="m-0 text-body text-ui-secondary">No finished runs in this period</p>;
  return <WorkflowTable rows={active} open={open} toggle={toggle} onOpenRuns={onOpenRuns} openRunsState={openRunsState} />;
}

export function AnalyticsRuns({ data, range, workflow, onOpenRuns, openRunsState, inspection }: {
  data: AnalyticsData; range: ActivityDateRange; workflow: string; onOpenRuns?: OpenRuns; openRunsState: OpenRunsState; inspection: RunsInspection;
}) {
  const shown = data.workflows.filter(row => workflow === "all" || row.id === workflow);
  const buckets = analyticsBuckets(range, shown);
  const totals = { done: shown.reduce((n, r) => n + r.done, 0), failed: shown.reduce((n, r) => n + r.failed, 0), attention: shown.reduce((n, r) => n + r.attention, 0) };
  const days = buckets.map(bucket => ({ label: bucket.label, date: analyticsPeriodLabel({ from: bucket.start, to: bucket.end }) }));
  const series = OUTCOMES.map(outcome => ({ id: outcome.key, color: outcome.color, values: buckets.map(bucket => bucket[outcome.key]) }));
  const typical = workflow === "all" ? (finished(totals) === 0 ? null : data.typicalSeconds) : shown[0] ? rowTypicalSeconds(shown[0]) : null;
  const opens = (metric: "failed" | "outstanding", id?: string) => onOpenRuns && openRunsState !== "held-period" ? () => onOpenRuns(metric, id) : undefined;
  const locked = openRunsState === "unavailable";
  const scope = workflow === "all" ? undefined : workflow;
  const index = inspection.active?.index;
  const counts = index === undefined ? totals : buckets[index];
  const total = finished(counts);
  const timing = index === undefined ? typical : inspectedTime(data, buckets[index], index, scope);
  return <StackedBars label="Runs per day" days={days} series={series} inspection={inspection}
        details={point => {
          const bucket = buckets[point];
          const runs = finished(bucket);
          return {
            title: `${runs} ${runs === 1 ? "run" : "runs"}`,
            rows: [
              { name: "Runs", value: String(runs) },
              ...OUTCOMES.map(({ key, label, status }) => ({ name: label, status, value: `${bucket[key]} · ${share(bucket[key], runs)}` })),
              { name: "Typical time", value: analyticsClock(inspectedTime(data, bucket, point, scope)) },
            ],
          };
        }}
        header={<dl className="m-0 mb-6 grid grid-cols-5 gap-4">
          <Figure label="Runs" value={String(total)} />
          <Figure label="Done" status="verifiedDone" value={String(counts.done)} note={share(counts.done, total)} />
          <Figure label="Failed" status="failed" value={String(counts.failed)} note={share(counts.failed, total)}
            onOpen={totals.failed ? opens("failed", scope) : undefined} locked={locked} inspecting={index !== undefined} />
          <Figure label="Needs attention" status="parked" value={String(counts.attention)} note={share(counts.attention, total)}
            onOpen={totals.attention ? opens("outstanding", scope) : undefined} locked={locked} inspecting={index !== undefined} />
          <Figure label="Typical time" value={analyticsClock(timing)} />
        </dl>} />
}

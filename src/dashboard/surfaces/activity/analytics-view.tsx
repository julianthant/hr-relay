import { ArrowUpRight, ChevronDown } from "lucide-react";
import { Fragment, useState, type KeyboardEvent, type Ref } from "react";
import {
  SegmentedChoice, Button, DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator,
  DropdownMenuTrigger, DelayedSpinner, StatusDot, Table, TableDetails, TableOpener, TBody, TD, TH, THead, Tooltip, TR, type DsStatus,
} from "../../ds/ui.js";
import { DS_STATUS } from "../../ds/primitives/status-model.js";
import { dsIcon, dsText } from "../../ds/theme/tokens.js";
import { DateRangeFields, DateRangeProblem } from "../shared/date-range-choice.js";
import { customDatesProblem, useDateRangeChoice } from "../shared/date-range-choice-model.js";
import { SmallLine, StackedBars } from "./analytics-charts.js";
import { isActivityCalendarDate, type ActivityDateRange } from "./activity-model.js";
import { analyticsBuckets, analyticsClock, analyticsPeriodLabel, bucketCounts, finished, rowTypicalSeconds, share, shiftDate,
  type AnalyticsData, type AnalyticsWorkflow, type ChartInspection } from "./analytics-model.js";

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

function PeriodChoice({ dates, section }: { dates: ReturnType<typeof useDateRangeChoice>; section: string }) {
  const short = dates.options.slice(0, 2).map(({ value }, index) => ({ value, label: index === 0 ? "7d" : "30d" }));
  const longer = dates.options.slice(2);
  const selected = longer.find(option => option.value === dates.value);
  const label = selected ? selected.value === "Last 90 days" ? "90d" : selected.label : "More";
  return <div className="analytics-period flex shrink-0 items-center rounded-lg bg-ui-fill">
    <SegmentedChoice hideLabel label={`${section} period`} value={dates.value ?? ""} options={short} onChange={dates.choose} />
    <DropdownMenu>
      <DropdownMenuTrigger asChild><Button variant="outline" size="sm" className="ds-menu-trigger" aria-label={`${selected?.label ?? "More"} Dates`}
        iconAfter={<ChevronDown aria-hidden className="size-3.5" />}>{label}</Button></DropdownMenuTrigger>
      <DropdownMenuContent align="start" aria-label="Dates">
        <DropdownMenuRadioGroup value={selected?.value ?? ""} onValueChange={dates.choose}>
          {longer.map(option => <DropdownMenuRadioItem closeOnClick key={option.value} value={option.value} aria-label={option.label}>{option.label}</DropdownMenuRadioItem>)}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  </div>;
}

export function AnalyticsToolbar({ section, period, shown, reading, workflows, workflow, onWorkflow, toolbarFocus, inspected }: {
  section: string; period: { range: ActivityDateRange; today: string; onRange: (range: ActivityDateRange) => void };
  shown: ActivityDateRange; reading: boolean; inspected?: string | null;
  workflows: readonly AnalyticsWorkflow[]; workflow: string; onWorkflow: (id: string) => void;
  toolbarFocus?: { row: Ref<HTMLDivElement>; menu: Ref<HTMLDivElement> };
}) {
  const { range, today, onRange } = period;
  const dates = useDateRangeChoice({ range, today, shortcuts: presetRanges(today), problemOf: periodProblem, onRange });
  const interval = isActivityCalendarDate(shown.from) && isActivityCalendarDate(shown.to) && shown.from <= shown.to ? analyticsPeriodLabel(shown) : null;
  const runs = section === "Runs";
  const controls = <div className="analytics-controls flex min-w-0 flex-wrap items-end gap-2">
    <PeriodChoice dates={dates} section={section} />
    <DateRangeFields dates={dates} />
    {section !== "Assistant" && <WorkflowMenu workflow={workflow} workflows={workflows} onWorkflow={onWorkflow} menuRef={toolbarFocus?.menu} />}
  </div>;
  return <div ref={toolbarFocus?.row} className="ds-toolbar-row grid min-w-0 gap-3">
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-ui-stroke pb-3">
      <div className="grid gap-0.5">
        <h2 className={`m-0 ${dsText.section} font-medium text-ui-primary`}>{runs ? "Run history" : section}</h2>
        <div className="flex items-center gap-2 text-control tabular-nums text-ui-secondary">
          {interval && <span data-analytics-period>{inspected ?? interval}</span>}
          <span aria-hidden data-analytics-reading={reading ? "" : undefined} className="inline-flex size-4 items-center justify-center">{reading && <DelayedSpinner />}</span>
        </div>
      </div>
      {!runs && controls}
    </header>
    {runs && controls}
    <DateRangeProblem dates={dates} problem={periodProblem(dates.finished, dates.finished.day)} />
  </div>;
}

const unavailableActionClass = "aria-disabled:pointer-events-none aria-disabled:opacity-45";

function preventRunActivation(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.key === "Enter" || event.key === " ") event.preventDefault();
}

function Figure({ label, status, value, note, onOpen, locked = false, inspecting = false }: {
  label: string; status?: DsStatus; value: string; note?: string; onOpen?: () => void; locked?: boolean; inspecting?: boolean;
}) {
  const number = <span className={`${dsText.section} tabular-nums text-ui-primary`}>{value}</span>;
  const mark = <span aria-hidden className="pointer-events-none absolute left-0 top-0 flex h-10 w-1 rounded-full">
    {status ? <StatusDot status={status} className={`h-full w-full border-0 ${DS_STATUS[status].dot}`} />
      : <span className="w-full rounded-full bg-ui-muted" />}
  </span>;
  const displayValue = onOpen ? <button type="button" aria-label={`Open ${label.toLowerCase()} runs`} disabled={inspecting} aria-disabled={locked || undefined}
      className={`enabled:cursor-pointer rounded-sm border-0 bg-transparent p-0 underline-offset-4 outline-none enabled:hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--ds-accent)] ${unavailableActionClass}`}
      onKeyDown={locked ? preventRunActivation : undefined} onClick={locked || inspecting ? undefined : onOpen}>{number}</button> : number;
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

export function AssistantCharts({ assistant, range }: { assistant: AnalyticsData["assistant"]; range: ActivityDateRange }) {
  const buckets = analyticsBuckets(range, []);
  const messages = bucketCounts(buckets, assistant.messages), proposed = bucketCounts(buckets, assistant.actions.map(row => ({ date: row.date, count: row.proposed })));
  const messageTotal = messages.reduce((n, value) => n + value, 0), proposedTotal = proposed.reduce((n, value) => n + value, 0);
  if (messageTotal + proposedTotal === 0) return <p className="m-0 text-body text-ui-secondary">No assistant use in this period</p>;
  const smallDays = buckets[0].step === 1 && buckets.length <= 7
    ? buckets.map(({ date, label, step }) => ({ date, label: label.split(" ")[0] ?? label, step })) : buckets;
  return <div className="grid grid-cols-2 gap-10">
    <SmallLine label="Messages" name="Messages" days={smallDays} values={messages} total={messageTotal} source={assistant} />
    <SmallLine label="Proposed actions" name="Proposed" days={smallDays} values={proposed} total={proposedTotal} source={assistant} />
  </div>;
}

type Results = { data: AnalyticsData; workflow: string; onOpenRuns?: OpenRuns; openRunsState: OpenRunsState };

export function AnalyticsRuns({ data, range, inspection, workflow, onOpenRuns, openRunsState }: {
  data: AnalyticsData; range: ActivityDateRange; inspection: ChartInspection; workflow: string;
  onOpenRuns?: OpenRuns;
  openRunsState: OpenRunsState;
}) {
  const shown = data.workflows.filter(row => workflow === "all" || row.id === workflow);
  const scope = workflow === "all" ? undefined : workflow;
  const times = data.bucketTimes && (data.bucketTimes.get(scope) ?? new Map<number, number>());
  const buckets = analyticsBuckets(range, shown, times);
  const totals = { done: shown.reduce((n, r) => n + r.done, 0), failed: shown.reduce((n, r) => n + r.failed, 0), attention: shown.reduce((n, r) => n + r.attention, 0) };
  const typical = workflow === "all" ? (finished(totals) === 0 ? null : data.typicalSeconds) : shown[0] ? rowTypicalSeconds(shown[0]) : null;
  const locked = openRunsState === "unavailable";
  const renderLegend = (index: number | null) => {
    const counts = index === null ? { ...totals, typicalSeconds: typical } : buckets[index];
    const total = finished(counts);
    const opens = (metric: "failed" | "outstanding") => onOpenRuns && openRunsState !== "held-period" ? () => onOpenRuns(metric, scope) : undefined;
    return <dl className="analytics-legend m-0 mt-5 grid grid-cols-3 gap-x-4 gap-y-3">
      <Figure label="Runs" value={String(total)} />
      <Figure label="Done" status="verifiedDone" value={String(counts.done)} note={share(counts.done, total)} />
      <Figure label="Failed" status="failed" value={String(counts.failed)} note={share(counts.failed, total)}
        onOpen={totals.failed ? opens("failed") : undefined} locked={locked} inspecting={index !== null} />
      <Figure label="Needs attention" status="parked" value={String(counts.attention)} note={share(counts.attention, total)}
        onOpen={totals.attention ? opens("outstanding") : undefined} locked={locked} inspecting={index !== null} />
      <Figure label="Typical time" value={analyticsClock(counts.typicalSeconds)} />
    </dl>;
  };
  return <StackedBars key={inspection.interval} days={buckets} outcomes={OUTCOMES} renderFooter={renderLegend} inspection={inspection} />;
}

export function AnalyticsWorkflows({ data, workflow, onOpenRuns, openRunsState }: Results) {
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (id: string) => setOpen(current => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const shown = data.workflows.filter(row => workflow === "all" || row.id === workflow);
  const active = shown.filter(row => finished(row) > 0);
  return active.length === 0 ? <p className="m-0 text-body text-ui-secondary">No finished runs in this period</p> :
    <WorkflowTable rows={active} open={open} toggle={toggle} onOpenRuns={onOpenRuns} openRunsState={openRunsState} />;
}

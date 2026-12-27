import { toastSentence } from "../../../ds/primitives/toast-model.js";
import { Fragment, memo, useRef, useState, type ComponentProps } from "react";
import { AlertTriangle, ArrowUpRight, ChevronDown, ClipboardList } from "lucide-react";
import {
  Button, ChoicePicker, DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger, EmptyState,
  FailureNotice, KeyValueList, Notice, PageHeading, PageTop, Popover, PopoverContent, PopoverTrigger, SearchInput, Spinner,
  Table, TableDetails, TableOpener, TableScroll, TableStatus, TBody, TD, TH, THead, Tooltip, TR,
} from "../../../ds/ui.js";
import { dsFocus, dsIcon } from "../../../ds/theme/tokens.js";
import { cn } from "../../../lib/class-names.js";
import { DAILY_RECORD_RESULT_LABELS, DailyRecordSchema, DAILY_RECORDS_PAGE_SIZE, DAILY_RECORDS_SEARCH_MAX, type DailyRecord } from "../../../../models/dashboard/daily-records.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/queue-fields.js";
import { WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { DateRangeFields, DateRangePicker, DateRangeProblem } from "../../shared/date-range-choice.js";
import { LoadingRegion, SkeletonText } from "../../shared/loading/loading.js";
import { useDashboardCommandBinding } from "../../../state/client-context-model.js";
import { READ_ONLY_REASONS } from "../../../state/dashboard-access-model.js";
import { canExportRecords, failureText } from "./daily-records-read.js";
import { useDailyRecords, useSidewaysScroll, useUnreadableRun, type DailyRecordsViewModel } from "./daily-records-model.js";
import { emptyRecordsTitle, evidenceNames, exportGroups, exportUnavailable, identityExceptions,
  recordEvidence, recordTitle, isStale, RESULT_STATUS, RESULTS, recordTime, useRecordDates } from "./daily-records-presentation.js";
import "../spreadsheet-library.css";
const FAILURE_HEIGHT = "min-h-[calc(100vh-14rem)]";
type OpenRun = (runId: string, day?: string) => void;
type RecordDates = ReturnType<typeof useRecordDates>;
type RecordsValue = NonNullable<DailyRecordsViewModel["snapshot"]["value"]>;
type RecordsSelection = RecordsValue["selection"];

function RecordsToolbar({ model, dates }: { model: DailyRecordsViewModel; dates: RecordDates }) {
  const { query, metadata, change, searchField } = model;
  const bootstrap = useDashboardCommandBinding()?.authority.epoch.bootstrap.workflows;
  const workflows = metadata?.workflows ?? [];
  const options = [{ value: "", label: "All workflows" }, ...workflows.map(workflow => ({ value: workflow.workflowId, label: workflow.label }))];
  if (query.workflow && !workflows.some(workflow => workflow.workflowId === query.workflow)) {
    const label = metadata ? UNAVAILABLE_WORKFLOW_LABEL
      : bootstrap?.find(workflow => workflow.id === query.workflow)?.label ?? "Selected workflow";
    options.push({ value: query.workflow, label });
  }
  const { text, type } = searchField;
  return <div className="ds-toolbar-row flex flex-wrap items-end gap-2 [--ds-row-control-h:32px]">
    <DateRangePicker dates={dates} />
    <SearchInput aria-label="Search records" placeholder="Search" className="min-w-[160px] flex-1" maxLength={DAILY_RECORDS_SEARCH_MAX} autoComplete="off" spellCheck={false}
      value={text} onChange={event => type(event.target.value)} onClear={() => type("")} />
    <div className="ml-auto flex flex-wrap items-end justify-end gap-2">
      <ChoicePicker hideLabel label="Workflow" value={query.workflow ?? ""} options={options}
        onChange={value => change({ workflow: value === "" ? undefined : WorkflowIdSchema.parse(value) })} />
      <ChoicePicker hideLabel label="Result" value={query.outcome ?? ""} options={RESULTS}
        onChange={value => change({ outcome: value === "" ? undefined : DailyRecordSchema.shape.outcome.parse(value) })} />
      <RecordExport model={model} draft={dates.draft} />
    </div>
  </div>;
}

function ExportChoices({ model }: { model: DailyRecordsViewModel }) {
  const { snapshot, query, change, download } = model;
  if (!query.workflow) return <DropdownMenuGroup><DropdownMenuLabel>Export which workflow?</DropdownMenuLabel>
    {snapshot.value?.workflows.map(({ workflowId, label }) => <DropdownMenuItem key={workflowId} closeOnClick={false} onSelect={() => change({ workflow: workflowId })}>{label}</DropdownMenuItem>)}
  </DropdownMenuGroup>;
  return exportGroups(query, snapshot.value).map(({ scope, label }) => {
    const disabled = !canExportRecords(snapshot, scope);
    return <DropdownMenuGroup key={scope}><DropdownMenuLabel>{label}</DropdownMenuLabel>
      <DropdownMenuItem disabled={disabled} onSelect={() => download({ scope, format: "xlsx" })}>Excel (.xlsx)</DropdownMenuItem>
      <DropdownMenuItem disabled={disabled} onSelect={() => download({ scope, format: "csv" })}>CSV (.csv)</DropdownMenuItem>
    </DropdownMenuGroup>;
  });
}

function RecordExport({ model, draft }: { model: DailyRecordsViewModel; draft: RecordDates["draft"] }) {
  const { query, snapshot: { exporting }, readOnly } = model;
  const changed = draft && (draft.from !== query.from || draft.to !== query.to);
  const unavailable = exportUnavailable(model);
  const reason = unavailable ?? readOnly;
  const trigger = <DropdownMenuTrigger asChild><Button className="ds-menu-trigger" disabled={changed || exporting || reason !== undefined}
      aria-busy={exporting} iconAfter={exporting ? <Spinner /> : <ChevronDown aria-hidden className={dsIcon.md} />}>Export</Button></DropdownMenuTrigger>;
  return <DropdownMenu key={String(changed || unavailable !== undefined)}>
    <Tooltip content={reason === READ_ONLY_REASONS.sample ? undefined : reason}>
      <span role={reason ? "group" : undefined} aria-label={reason} className="inline-flex">{trigger}</span></Tooltip>
    <DropdownMenuContent align="end" aria-label="Export records" className="min-w-[220px]"><ExportChoices model={model} /></DropdownMenuContent>
  </DropdownMenu>;
}

function CopyRunId({ runId }: { runId: string }) {
  const [result, setResult] = useState("Copy run ID");
  return <Button variant="ghost" size="sm" aria-live="polite" onClick={() => {
    navigator.clipboard.writeText(runId).then(() => setResult("Copied"), () => setResult("Could not copy"));
  }}>{result}</Button>;
}

function RecordEvidence({ row, columns, onOpenRun, stale }: { row: DailyRecord; columns: number; onOpenRun?: OpenRun; stale: boolean }) {
  return <TableDetails columns={columns}>
    <dl className="ds-usage-details !grid-cols-[max-content_minmax(0,1fr)] !gap-x-8 [overflow-wrap:anywhere]">{recordEvidence(row).map(({ key, value }) => <Fragment key={key}>
      <dt className="!text-ui-muted">{key}</dt><dd className="m-0 !whitespace-normal">{value}</dd>
    </Fragment>)}</dl>
    <div className="-ml-2 mt-3 flex gap-1">
      {onOpenRun && <Button variant="ghost" size="sm" className="aria-disabled:opacity-45" aria-disabled={stale} iconAfter={<ArrowUpRight aria-hidden className={dsIcon.md} />} onClick={() => {
        if (!stale) onOpenRun(row.link.runId, row.link.partitionDay ?? searchPartitionDay(new Date(row.queuedAt)));
      }}>Open Logs</Button>}
      <CopyRunId runId={row.runId} />
    </div>
  </TableDetails>;
}

function RecordRow({ row, name, workflow, time, evidence }: {
  row: DailyRecord; name: string | undefined; workflow: string | undefined; time: string; evidence: { stale: boolean; onOpenRun?: OpenRun };
}) {
  const [open, setOpen] = useState(false);
  const { identity, tone } = recordTitle(row);
  const toggle = () => setOpen(!open);
  return <>
    <TR interactive open={open} onClick={toggle}>
      <TableOpener className="ds-table-held" label={`${open ? "Hide" : "Show"} evidence for ${name}`} open={open} onToggle={toggle} />
      <TH scope="row" className="ds-table-held records-person [overflow-wrap:anywhere]"><span className={tone}>{identity}</span></TH>
      {workflow !== undefined && <TD className="records-workflow">{workflow}</TD>}
      <TD><TableStatus status={RESULT_STATUS[row.outcome]}>{DAILY_RECORD_RESULT_LABELS[row.outcome]}
        {row.attempt > 1 && <span className="tabular-nums text-ui-muted">Attempt {row.attempt}</span>}</TableStatus></TD>
      <TD align="right" tone="quiet" className="whitespace-nowrap">{time}</TD>
    </TR>
    {open && <RecordEvidence row={row} columns={3 + Number(workflow !== undefined)} {...evidence} />}
  </>;
}

function RecordsSummary({ value, previous }: { value: RecordsValue; previous: boolean }) {
  const { totals } = value;
  const exceptions = identityExceptions(totals);
  const count = exceptions.reduce((sum, { records }) => sum + records, 0);
  return <div className="flex items-center gap-x-1.5 text-body text-ui-secondary">
    <span role="status">
      {previous && "Previous result · "}{totals.records} {totals.records === 1 ? "record" : "records"} · {totals.distinctPeople} {totals.distinctPeople === 1 ? "person" : "people"}
    </span>
    {count > 0 && <><span aria-hidden>·</span><Popover><PopoverTrigger asChild>
      <Button variant="ghost" size="sm" className="-ml-1.5" icon={<AlertTriangle aria-hidden className={`${dsIcon.sm} text-ui-warning`} />}>{count} not fully identified</Button>
    </PopoverTrigger><PopoverContent title="Not fully identified" hideTitle hideClose width="sm">
      <div className="px-2 py-1"><KeyValueList items={exceptions.map(({ label, records }) => ({ key: label, value: records }))} /></div>
    </PopoverContent></Popover></>}
  </div>;
}

function RecordsPager({ model, value }: { model: DailyRecordsViewModel; value: RecordsValue }) {
  const { offset, nextOffset, rows, totals } = value;
  if (offset === 0 && nextOffset === null) return null;
  const locked = model.searching || isStale(model.snapshot) || model.snapshot.exporting;
  const turn = (target: number | null) => () => {
    if (!locked && target !== null) model.page(target);
  };
  const previous = offset === 0 ? null : Math.max(0, offset - DAILY_RECORDS_PAGE_SIZE);
  return <nav aria-label="Record pages" className="flex items-center justify-end gap-2 text-body text-ui-secondary">
    <span className="mr-1 tabular-nums">{offset + 1}–{offset + rows.length} of {totals.records}</span>
    <Button size="sm" className="aria-disabled:opacity-45" aria-disabled={locked || previous === null} onClick={turn(previous)}>Previous</Button>
    <Button size="sm" className="aria-disabled:opacity-45" aria-disabled={locked || nextOffset === null} onClick={turn(nextOffset)}>Next</Button>
  </nav>;
}

function RecordsTableFrame({ selection: { from, to, workflow }, label, children, ...frame }: Omit<ComponentProps<typeof TableScroll>, "on"> & { selection: RecordsSelection; label: string }) {
  const columns = cn("records-frame", workflow === undefined && "records-workflows", from !== to && "records-days", frame.className);
  return <TableScroll {...frame} className={columns}><Table label={label} on="page" layout="fixed" opens>
    <THead><TR><TH className="ds-table-mark ds-table-held"><span className="sr-only">Evidence</span></TH><TH className="ds-table-held">Person</TH>
      {workflow === undefined && <TH className="records-workflow">Workflow</TH>}<TH className="records-result">Result</TH><TH align="right" className="records-time">Time</TH></TR></THead>
    <TBody>{children}</TBody>
  </Table></TableScroll>;
}

const RecordsFrame = memo(function RecordsFrame({ value, stale, onOpenRun }: { value: RecordsValue; stale: boolean; onOpenRun?: OpenRun }) {
  const { scrolls, frame } = useSidewaysScroll();
  const { selection, workflows, rows } = value;
  const names = evidenceNames(rows);
  const evidence = { stale, onOpenRun };
  return <RecordsTableFrame ref={frame} selection={selection} label="Daily record worksheet" region={scrolls ? "Record rows" : undefined}
    className={scrolls ? `max-h-[min(70vh,640px)] overflow-y-auto ${dsFocus}` : "overflow-visible"}>
    {rows.map(row => <RecordRow key={row.id} row={row} name={names.get(row.id)} time={recordTime(row, selection)} evidence={evidence}
      workflow={selection.workflow ? undefined : workflows.find(workflow => workflow.workflowId === row.workflowId)?.label ?? UNAVAILABLE_WORKFLOW_LABEL} />)}
  </RecordsTableFrame>;
});

function RecordsTable({ model, value, onOpenRun }: { model: DailyRecordsViewModel; value: RecordsValue; onOpenRun?: OpenRun }) {
  if (value.rows.length === 0) return <div role="status"><EmptyState className="min-h-[60vh]"
    icon={<ClipboardList aria-hidden className="size-6 text-ui-muted" />} title={emptyRecordsTitle(value, model.today, model.shownSearch)} /></div>;
  return <>
    <RecordsFrame key={value.offset} value={value} stale={isStale(model.snapshot)} onOpenRun={onOpenRun} />
    <RecordsPager model={model} value={value} />
  </>;
}
function RecordsSkeleton({ selection }: { selection: RecordsSelection }) {
  return <LoadingRegion label="Loading records"><span className="sr-only">Loading records…</span><div aria-hidden>
    <RecordsTableFrame selection={selection} label="Records loading" className="overflow-hidden">
      {Array.from({ length: 8 }, (_, row) => <TR key={row}>
        <TD className="ds-table-mark ds-table-held"><span /></TD><TD className="ds-table-held"><SkeletonText className="w-32" /></TD>
        {selection.workflow === undefined && <TD><SkeletonText className="w-24" /></TD>}
        <TD><SkeletonText className="w-20" /></TD><TD align="right"><SkeletonText className="ml-auto w-14" /></TD>
      </TR>)}
    </RecordsTableFrame>
  </div></LoadingRegion>;
}
type RecordsProblem = NonNullable<DailyRecordsViewModel["snapshot"]["failure"]>;
type FailureProps = { metadata: DailyRecordsViewModel["metadata"]; exporting?: boolean; retry: () => void; onOpenRun?: OpenRun };
function UnreadableRecordsFailure({ failure, metadata, exporting, onOpenRun }: FailureProps & { failure: Extract<RecordsProblem, { kind: "unreadable" }> }) {
  const label = useUnreadableRun(failure, metadata);
  return <FailureNotice empty={!exporting} className={exporting ? undefined : FAILURE_HEIGHT} sentence={`Could not read a run${label ? ` in ${label}` : ""}`}
    action={onOpenRun && { label: "Open Logs", onClick: () => onOpenRun(failure.runId) }} />;
}
function RecordsFailure({ failure, ...props }: FailureProps & { failure: RecordsProblem }) {
  if (failure.kind === "unreadable") return <UnreadableRecordsFailure failure={failure} {...props} />;
  const { exporting, retry } = props;
  const { sentence, action } = failureText(failure, exporting === true);
  if (exporting && failure.kind !== "stale") return <Notice tone="warning" title={toastSentence(sentence, "Could not download records")} />;
  return <FailureNotice empty={!exporting} className={exporting ? undefined : FAILURE_HEIGHT} sentence={sentence} action={action === undefined ? undefined : { label: action, onClick: retry }} />;
}
function RecordsStatus({ model, failureProps }: { model: DailyRecordsViewModel; failureProps: FailureProps }) {
  const { snapshot, query, valid, searching } = model;
  const { value, exportFailure, failure, loading } = snapshot;
  if (!valid) return <FailureNotice sentence={query.from && query.to ? "Select up to 31 consecutive days in order" : "Choose both dates"} />;
  const exportProblem = exportFailure && <RecordsFailure failure={exportFailure} {...failureProps} exporting />;
  if (exportFailure?.kind === "stale" || exportFailure?.kind === "unreadable") return exportProblem;
  if (failure) return null;
  if (value) return <>{value.rows.length > 0 && <RecordsSummary value={value} previous={isStale(snapshot) && !searching} />}{exportProblem}</>;
  return loading && <LoadingRegion label="Loading record count"><SkeletonText className="w-40 text-body" /></LoadingRegion>;
}

export function DailyRecords({ onOpenRun }: { onOpenRun?: OpenRun }) {
  const section = useRef<HTMLElement>(null);
  const model = useDailyRecords(section);
  const dates = useRecordDates(model);
  const { snapshot, metadata } = model;
  const retry = () => {
    section.current?.focus();
    model.retry();
  };
  const failureProps = { metadata, retry, onOpenRun };
  return <div className="hub-sheets-library settings-compact-page min-w-0"><PageTop><PageHeading title="Records" /></PageTop><section ref={section} tabIndex={-1}
    aria-label="Daily records" className="settings-compact-page ds-table-list !gap-2 min-w-0 scroll-mt-4">
    <RecordsToolbar model={model} dates={dates} />
    <div data-records-line className="flex h-8 items-center gap-3 [--ds-row-control-h:32px]" onClickCapture={({ target, detail }) => {
      const button = detail > 0 && target instanceof Element && target.closest('[data-slot="calendar-nav-button"]');
      const grid = button && button.closest(".ds-calendar")?.querySelector('[role="grid"]');
      if (!grid) return;
      const observer = new MutationObserver(() => {
        observer.disconnect();
        if (document.activeElement === button) grid.querySelector<HTMLElement>('[tabindex="0"]')?.focus();
      });
      observer.observe(grid, { attributeFilter: ["aria-label"] });
    }}>
      <DateRangeFields dates={dates} inline />
      <DateRangeProblem dates={dates} problem={dates.problem} />
      <div className="ml-auto flex shrink-0 items-center"><RecordsStatus model={model} failureProps={failureProps} /></div>
    </div>
    {snapshot.failure && <RecordsFailure failure={snapshot.failure} {...failureProps} />}
    {snapshot.exporting && <p role="status" className="sr-only">Preparing download…</p>}
    {!snapshot.failure && (snapshot.value ? <RecordsTable model={model} value={snapshot.value} onOpenRun={onOpenRun} /> : snapshot.loading && <RecordsSkeleton selection={model.query} />)}
  </section></div>;
}

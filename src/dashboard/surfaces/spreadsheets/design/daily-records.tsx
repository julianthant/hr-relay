import { toastSentence } from "../../../ds/primitives/toast-model.js";
import { Fragment, useRef, useState, type ComponentProps } from "react";
import { AlertTriangle, ArrowDown, ArrowUp, ArrowUpRight, ChevronDown, ClipboardList } from "lucide-react";
import {
  Button, DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger, EmptyState,
  FailureNotice, KeyValueList, Notice, PageHeading, PageTop, Popover, PopoverContent, PopoverTrigger, SearchInput, Spinner,
  Table, TableDetails, TableOpener, TableScroll, TableStatus, TBody, TD, TH, THead, Tooltip, TR,
} from "../../../ds/ui.js";
import { DropdownMenuCheckboxItem } from "../../../ds/primitives/dropdown-menu-selection.js";
import { useSkeletonWait } from "../../../ds/primitives/skeleton-wait-model.js";
import { dsFocus, dsIcon, dsMotion } from "../../../ds/theme/tokens.js";
import { cn } from "../../../lib/class-names.js";
import { DAILY_RECORD_RESULT_LABELS, DAILY_RECORDS_PAGE_SIZE, DAILY_RECORDS_SEARCH_MAX, type DailyRecord } from "../../../../models/dashboard/daily-records.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/queue-fields.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { DateRangeFields, DateRangePicker, DateRangeProblem } from "../../shared/date-range-choice.js";
import { LoadingRegion, SkeletonText } from "../../shared/loading/loading.js";
import { READ_ONLY_REASONS } from "../../../state/dashboard-access-model.js";
import { canExportRecords, failureText } from "./daily-records-read.js";
import { sortDirection, type SortColumn, useDailyRecords, useSidewaysScroll, useUnreadableRun, type DailyRecordsViewModel } from "./daily-records-model.js";
import { chosen, RESULTS, workflowPatch } from "./daily-records-selection.js";
import { exportWorkflows, workflowOptions, emptyRecordsTitle, evidenceNames, exportGroups, identityExceptions,
  recordEvidence, recordTitle, isStale, RESULT_STATUS, recordTime, useRecordDates, withDraftDates } from "./daily-records-presentation.js";
import "../spreadsheet-library.css";
const FAILURE_HEIGHT = "min-h-[calc(100vh-14rem)]";
type OpenRun = (runId: string, day?: string) => void;
type RecordDates = ReturnType<typeof useRecordDates>;
type RecordsValue = NonNullable<DailyRecordsViewModel["snapshot"]["value"]>;
function RecordFilter<T extends string>({ label, plural, options, values, onChange }: {
  label: string; plural: string; options: { value: T; label: string }[]; values: T[]; onChange: (values: T[]) => void;
}) {
  const all = `All ${plural}`;
  const summary = values.length > 1 ? `${values.length} ${plural}` : options.find(option => option.value === values[0])?.label ?? all;
  return <DropdownMenu>
    <Tooltip content={summary} whenCut><DropdownMenuTrigger asChild>
      <Button aria-label={`${summary} ${label}`} className={cn("ds-menu-trigger justify-between", label === "Workflow" ? "w-[144px]" : "w-[132px]")}>
        <span className="min-w-0 flex-1 truncate text-left">{summary}</span><ChevronDown aria-hidden data-icon="inline-end" className={cn(dsIcon.md, "shrink-0")} />
      </Button>
    </DropdownMenuTrigger></Tooltip>
    <DropdownMenuContent aria-label={label}><DropdownMenuGroup>
      <DropdownMenuCheckboxItem aria-label={all} checked={!values.length} onCheckedChange={() => { if (values.length) onChange([]); }}>{all}</DropdownMenuCheckboxItem>
      {options.map(({ value, label: name }) => <DropdownMenuCheckboxItem key={value} aria-label={name} checked={values.includes(value)}
        onCheckedChange={checked => onChange(checked ? [...values, value] : values.filter(other => other !== value))}>{name}</DropdownMenuCheckboxItem>)}
    </DropdownMenuGroup></DropdownMenuContent>
  </DropdownMenu>;
}
function RecordsToolbar({ model, dates }: { model: DailyRecordsViewModel; dates: RecordDates }) {
  const { query, change, searchField: { text, type } } = model;
  return <div className="ds-toolbar-row flex flex-wrap items-end gap-2 [--ds-row-control-h:32px]">
    <DateRangePicker dates={dates} />
    <SearchInput aria-label="Search records" placeholder="Search" className="min-w-[160px] flex-1" maxLength={DAILY_RECORDS_SEARCH_MAX} autoComplete="off" spellCheck={false}
      value={text} onChange={event => type(event.target.value)} onClear={() => type("")} />
    <div className="ml-auto flex flex-wrap items-end justify-end gap-2">
      <RecordFilter label="Workflow" plural="workflows" options={workflowOptions(model)} values={chosen(query.workflow, query.workflowIds)}
        onChange={values => change(workflowPatch(values, query.sort))} />
      <RecordFilter label="Result" plural="results" options={RESULTS} values={chosen(query.outcome, query.outcomes)}
        onChange={values => change({ outcome: values.length === 1 ? values[0] : undefined, outcomes: values.length > 1 ? values : undefined })} />
      <RecordExport model={model} changed={dates.changed} />
    </div>
  </div>;
}
function ExportChoices({ model }: { model: DailyRecordsViewModel }) {
  const { snapshot, query, change, download } = model;
  if (!query.workflow) return <DropdownMenuGroup><DropdownMenuLabel>Export which workflow?</DropdownMenuLabel>
    {exportWorkflows(model).map(({ workflowId, label }) =>
      <DropdownMenuItem key={workflowId} onSelect={() => change(workflowPatch([workflowId], query.sort))}>{label}</DropdownMenuItem>)}
  </DropdownMenuGroup>;
  return exportGroups(query, snapshot.value).map(({ scope, label }) => {
    const disabled = !canExportRecords(snapshot, scope);
    return <DropdownMenuGroup key={scope}><DropdownMenuLabel>{label}</DropdownMenuLabel>
      <DropdownMenuItem disabled={disabled} onSelect={() => download({ scope, format: "xlsx" })}>Excel (.xlsx)</DropdownMenuItem>
      <DropdownMenuItem disabled={disabled} onSelect={() => download({ scope, format: "csv" })}>CSV (.csv)</DropdownMenuItem>
    </DropdownMenuGroup>;
  });
}
function RecordExport({ model, changed }: { model: DailyRecordsViewModel; changed: boolean }) {
  const { snapshot: { exporting, failure, loading, value }, readOnly } = model;
  const nothingKept = !loading && !failure && value?.coverage.firstDay === null;
  const unavailable = changed || (!model.query.workflow && exportWorkflows(model).length === 0);
  const reason = changed ? "Finish editing dates" : nothingKept ? emptyRecordsTitle(value, model.today) : unavailable ? loading ? "Wait for records to load" : "No records to export" : readOnly;
  const trigger = <DropdownMenuTrigger asChild><Button className="ds-menu-trigger" disabled={unavailable || exporting || readOnly !== undefined || nothingKept}
      iconAfter={exporting ? <Spinner /> : <ChevronDown aria-hidden className={dsIcon.md} />}>Export</Button></DropdownMenuTrigger>;
  return <DropdownMenu key={String(unavailable)}>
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
      }}>Open run</Button>}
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
function RecordsSummary({ value }: { value: RecordsValue }) {
  const { totals } = value;
  const exceptions = identityExceptions(totals);
  const count = exceptions.reduce((sum, { records }) => sum + records, 0);
  return <div className="flex items-center gap-x-1.5 text-body text-ui-secondary">
    <span role="status">
      {totals.records} {totals.records === 1 ? "record" : "records"} · {totals.distinctPeople} {totals.distinctPeople === 1 ? "person" : "people"}
    </span>
    {count > 0 && <><span aria-hidden>·</span><Popover><PopoverTrigger asChild>
      <Button variant="ghost" size="sm" className="-ml-1.5" icon={<AlertTriangle aria-hidden className={`${dsIcon.sm} text-ui-warning`} />}>{count} not fully identified</Button>
    </PopoverTrigger><PopoverContent title="Not fully identified" hideTitle hideClose width="sm">
      <div className="px-2 py-1"><KeyValueList items={exceptions.map(({ label, records }) => ({ key: label, value: records }))} /></div>
    </PopoverContent></Popover></>}
  </div>;
}
function RecordsPager({ model }: { model: DailyRecordsViewModel }) {
  const { snapshot, snapshot: { value, exporting }, turning } = model;
  const previous = value && value.offset > 0 ? Math.max(0, value.offset - DAILY_RECORDS_PAGE_SIZE) : null;
  const next = value?.nextOffset ?? null;
  if (!turning && previous === null && next === null) return null;
  const locked = isStale(snapshot) || exporting;
  const turn = (target: number | null) => () => { if (!locked && target !== null) model.page(target); };
  return <nav aria-label="Record pages" className="flex items-center justify-end gap-2 text-body text-ui-secondary">
    {value && <span className="mr-1 tabular-nums">{value.offset + 1}–{value.offset + value.rows.length} of {value.totals.records}</span>}
    <Button size="sm" className="aria-disabled:opacity-45" aria-disabled={locked || previous === null} onClick={turn(previous)}>Previous</Button>
    <Button size="sm" className="aria-disabled:opacity-45" aria-disabled={locked || next === null} onClick={turn(next)}>Next</Button>
  </nav>;
}
function SortHead({ column, model, ...cell }: ComponentProps<typeof TH> & { column: SortColumn; model: DailyRecordsViewModel }) {
  const { snapshot, sort, sortBy } = model;
  const locked = isStale(snapshot) || !snapshot.value || snapshot.exporting === true;
  const direction = sortDirection(column, snapshot.value ? sort : undefined);
  const Arrow = direction === "ascending" ? ArrowUp : ArrowDown;
  return <TH {...cell} sort={direction}>
    <button type="button" className={cn("ds-table-sort", dsFocus, dsMotion.fast)} aria-disabled={locked} onClick={() => { if (!locked) sortBy(column); }}>{column[0]?.toUpperCase()}{column.slice(1)}
      <Arrow aria-hidden />
    </button>
  </TH>;
}
function RecordsTable({ model, onOpenRun }: { model: DailyRecordsViewModel; onOpenRun?: OpenRun }) {
  const { scrolls, frame } = useSidewaysScroll();
  const { snapshot, query, today } = model;
  const { value } = snapshot;
  if (value?.rows.length === 0) return <div role="status"><EmptyState className="min-h-[60vh]"
    icon={<ClipboardList aria-hidden className="size-6 text-ui-muted" />} title={emptyRecordsTitle(value, today, query.search)} /></div>;
  if (!value && !snapshot.loading) return null;
  const { from, to, workflow } = value ? value.selection : query;
  const columns = cn("records-frame", !workflow && "records-workflows", from !== to && "records-days",
    scrolls ? `max-h-[min(70vh,640px)] overflow-y-auto ${dsFocus}` : "overflow-visible");
  const loadingStatus = value ? undefined : { role: "status", "aria-label": "Loading records", "aria-busy": true } as const;
  return <div {...loadingStatus}>
    {!value && <span className="sr-only">Loading records…</span>}
    <TableScroll ref={frame} className={columns} region={scrolls ? "Record rows" : undefined}>
      <Table label={value ? "Daily record worksheet" : "Records loading"} on="page" layout="fixed" opens>
        <THead><TR><TH className="ds-table-mark ds-table-held"><span className="sr-only">Evidence</span></TH>
          <SortHead column="person" model={model} className="ds-table-held" />
          {!workflow && <SortHead column="workflow" model={model} className="records-workflow" />}
          <SortHead column="result" model={model} className="records-result" />
          <SortHead column="time" model={model} align="right" className="records-time" />
        </TR></THead>
        <TBody>{value ? <RecordsRows value={value} stale={isStale(snapshot)} onOpenRun={onOpenRun} /> : <RecordsSkeleton workflows={!workflow} />}</TBody>
      </Table>
    </TableScroll>
  </div>;
}
function RecordsRows({ value, stale, onOpenRun }: { value: RecordsValue; stale: boolean; onOpenRun?: OpenRun }) {
  const { selection, workflows, rows } = value;
  const names = evidenceNames(rows);
  return rows.map(row => <RecordRow key={row.id} row={row} name={names.get(row.id)} time={recordTime(row, selection)} evidence={{ stale, onOpenRun }}
    workflow={selection.workflow ? undefined : workflows.find(workflow => workflow.workflowId === row.workflowId)?.label ?? UNAVAILABLE_WORKFLOW_LABEL} />);
}
function RecordsSkeleton({ workflows }: { workflows: boolean }) {
  const waiting = useSkeletonWait();
  return Array.from({ length: 8 }, (_, row) => <TR key={row} aria-hidden className={waiting ? "invisible" : undefined}>
    <TD className="ds-table-mark ds-table-held"><span /></TD><TD className="ds-table-held"><SkeletonText className="w-32" /></TD>
    {workflows && <TD><SkeletonText className="w-24" /></TD>}
    <TD><SkeletonText className="w-20" /></TD><TD align="right"><SkeletonText className="ml-auto w-14" /></TD>
  </TR>);
}
type RecordsProblem = NonNullable<DailyRecordsViewModel["snapshot"]["failure"]>;
type FailureProps = { metadata: DailyRecordsViewModel["metadata"]; exporting?: boolean; retry: () => void; onOpenRun?: OpenRun };
function UnreadableRecordsFailure({ failure, metadata, exporting, onOpenRun }: FailureProps & { failure: Extract<RecordsProblem, { kind: "unreadable" }> }) {
  const { run, label } = useUnreadableRun(failure, metadata);
  return <FailureNotice empty={!exporting} className={exporting ? undefined : FAILURE_HEIGHT} sentence={`Could not read run ${run}${label ? ` in ${label}` : ""}`}
    action={onOpenRun && { label: "Open run", onClick: () => onOpenRun(failure.runId) }} />;
}
function RecordsFailure({ failure, ...props }: FailureProps & { failure: RecordsProblem }) {
  if (failure.kind === "unreadable") return <UnreadableRecordsFailure failure={failure} {...props} />;
  const { exporting, retry } = props;
  const { sentence, action } = failureText(failure, exporting === true);
  if (exporting && failure.kind !== "stale") return <Notice tone="warning" title={toastSentence(sentence, "Could not download records")} />;
  return <FailureNotice empty={!exporting} className={exporting ? undefined : FAILURE_HEIGHT} sentence={sentence} action={action === undefined ? undefined : { label: action, onClick: retry }} />;
}
function RecordsStatus({ model, failureProps }: { model: DailyRecordsViewModel; failureProps: FailureProps }) {
  const { snapshot, query, valid } = model;
  const { value, exportFailure, failure, loading } = snapshot;
  if (!valid) return <FailureNotice sentence={query.from && query.to ? "Select up to 31 consecutive days in order" : "Choose both dates"} />;
  const exportProblem = exportFailure && <RecordsFailure failure={exportFailure} {...failureProps} exporting />;
  if (exportFailure?.kind === "stale" || exportFailure?.kind === "unreadable") return exportProblem;
  if (failure) return null;
  if (value) return <>{value.rows.length > 0 && <RecordsSummary value={value} />}{exportProblem}</>;
  return loading && <LoadingRegion label="Loading record count"><SkeletonText className="w-40 text-body" /></LoadingRegion>;
}
export function DailyRecords({ onOpenRun }: { onOpenRun?: OpenRun }) {
  const section = useRef<HTMLElement>(null);
  const records = useDailyRecords(section);
  const dates = useRecordDates(records);
  const model = withDraftDates(records, dates);
  const { snapshot, metadata, retry } = model;
  const failureProps = { metadata, retry, onOpenRun };
  return <div className="hub-sheets-library settings-compact-page min-w-0"><PageTop><PageHeading title="Records" /></PageTop><section ref={section} tabIndex={-1}
    aria-label="Daily records" className="settings-compact-page ds-table-list !gap-2 min-w-0 scroll-mt-4">
    <RecordsToolbar model={model} dates={dates} />
    <div data-records-line className="flex h-8 items-center gap-3 [--ds-row-control-h:32px]">
      <DateRangeFields dates={dates} inline />
      <DateRangeProblem dates={dates} problem={dates.problem} />
      <div className="ml-auto flex shrink-0 items-center"><RecordsStatus model={model} failureProps={failureProps} /></div>
    </div>
    {snapshot.failure && <RecordsFailure failure={snapshot.failure} {...failureProps} />}
    {model.searching && <p role="status" aria-label="Searching records" className="sr-only">Searching records…</p>}
    {snapshot.exporting && <p role="status" className="sr-only">Preparing download…</p>}
    {!snapshot.failure && <RecordsTable model={model} onOpenRun={onOpenRun} />}
    <RecordsPager model={model} />
  </section></div>;
}

import { Fragment, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, ArrowUpRight, ChevronDown, ChevronRight, ClipboardList } from "lucide-react";
import {
  Button, ChoicePicker, DateInput, DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger, EmptyState,
  FailureNotice, IconButton, KeyValueList, Notice, PageHeading, PageTop, Popover, PopoverContent, PopoverTrigger, Spinner, Table, TableMark, TableScroll, TableSkeleton, TableStatus, TBody, TD, TH, THead, Tooltip, TR,
} from "../../../ds/ui.js";
import { dsFocus, dsIcon } from "../../../ds/theme/tokens.js";
import { DAILY_RECORD_RESULT_LABELS, DailyRecordSchema, DAILY_RECORDS_PAGE_SIZE, type DailyRecord } from "../../../../models/dashboard/daily-records.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/queue-fields.js";
import { WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { formatCalendarDate } from "../../../lib/date-format.js";
import { LoadingRegion } from "../../shared/loading/loading.js";
import { useDashboardCommandBinding } from "../../../state/client-context-model.js";
import { READ_ONLY_REASONS } from "../../../state/dashboard-access-model.js";
import { canExportRecords, failureText } from "./daily-records-read.js";
import { groupRecordPage, useDailyRecords, useSidewaysScroll, useUnreadableRun, type DailyRecordsViewModel } from "./daily-records-model.js";
import {
  emptyRecordsTitle, evidenceNames, exportGroups, identityExceptions, NOTHING_KEPT,
  recordEvidence, recordTitle, isStale, RESULT_STATUS, RESULTS, recordGroups, useRecordDates,
} from "./daily-records-presentation.js";
import "../spreadsheet-library.css";

type OpenRun = (runId: string, day: string) => void;
type RecordsValue = NonNullable<DailyRecordsViewModel["snapshot"]["value"]>;

function RecordDateFields({ dates: { draft, range, edit, finish } }: { dates: ReturnType<typeof useRecordDates> }) {
  if (!draft) return null;
  return <div role="group" aria-label="Custom dates" className="record-dates flex gap-2">
    <DateInput name="from" label={{ text: "Start" }} value={draft.from} range={range}
      onChange={from => edit({ ...draft, from })} text={{ onCommit: from => finish({ ...draft, from }) }} />
    <DateInput name="to" label={{ text: "End" }} value={draft.to} range={range}
      onChange={to => edit({ ...draft, to })} text={{ onCommit: to => finish({ ...draft, to }) }} />
  </div>;
}

function RecordsToolbar({ model }: { model: DailyRecordsViewModel }) {
  const { query, metadata, change } = model;
  const dates = useRecordDates(model);
  const bootstrap = useDashboardCommandBinding()?.authority.epoch.bootstrap.workflows;
  const workflows = metadata?.workflows ?? [];
  const options = [{ value: "", label: "All workflows" }, ...workflows.map(workflow => ({ value: workflow.workflowId, label: workflow.label }))];
  if (query.workflow && !workflows.some(workflow => workflow.workflowId === query.workflow)) {
    const label = metadata ? UNAVAILABLE_WORKFLOW_LABEL
      : bootstrap?.find(workflow => workflow.id === query.workflow)?.label ?? "Selected workflow";
    options.push({ value: query.workflow, label });
  }
  return <div className="ds-toolbar-row records-choices flex flex-wrap items-end gap-2">
    <div className="flex flex-wrap items-end gap-x-2 gap-y-6">
      <ChoicePicker hideLabel label="Dates" className="min-w-[136px]" value={dates.value} options={dates.options} onChange={dates.choose} />
      <RecordDateFields dates={dates} />
    </div>
    <div className="ml-auto flex flex-wrap items-end justify-end gap-2">
      <ChoicePicker hideLabel label="Workflow" value={query.workflow ?? ""} options={options}
        onChange={value => change({ workflow: value === "" ? undefined : WorkflowIdSchema.parse(value) })} />
      <ChoicePicker hideLabel label="Result" value={query.outcome ?? ""} options={RESULTS}
        onChange={value => change({ outcome: value === "" ? undefined : DailyRecordSchema.shape.outcome.parse(value) })} />
      <RecordExport model={model} />
    </div>
    {dates.draft && <p role="status" className={dates.problem ? "m-0 basis-full text-[12px] leading-4 text-ui-secondary" : "sr-only"}>{dates.problem}</p>}
  </div>;
}

function ExportChoices({ model }: { model: DailyRecordsViewModel }) {
  const { snapshot, query, metadata, change, download } = model;
  if (!query.workflow) return <DropdownMenuGroup><DropdownMenuLabel>Export which workflow?</DropdownMenuLabel>
    {metadata?.workflows.map(({ workflowId, label }) => <DropdownMenuItem key={workflowId} closeOnClick={false} onSelect={() => change({ workflow: workflowId })}>{label}</DropdownMenuItem>)}
  </DropdownMenuGroup>;
  return exportGroups(query, snapshot.value).map(({ scope, label }) => {
    const disabled = !canExportRecords(snapshot, scope);
    return <DropdownMenuGroup key={scope}><DropdownMenuLabel>{label}</DropdownMenuLabel>
      <DropdownMenuItem disabled={disabled} onSelect={() => download({ scope, format: "xlsx" })}>Excel (.xlsx)</DropdownMenuItem>
      <DropdownMenuItem disabled={disabled} onSelect={() => download({ scope, format: "csv" })}>CSV (.csv)</DropdownMenuItem>
    </DropdownMenuGroup>;
  });
}

function RecordExport({ model }: { model: DailyRecordsViewModel }) {
  const { snapshot: { exporting, value }, readOnly } = model;
  const nothingKept = value?.coverage.firstDay === null;
  const trigger = <DropdownMenuTrigger asChild>
    <Button className="ds-menu-trigger" disabled={exporting || readOnly !== undefined || nothingKept}
      iconAfter={exporting ? <Spinner /> : <ChevronDown aria-hidden className={dsIcon.md} />}>Export</Button>
  </DropdownMenuTrigger>;
  return <DropdownMenu>
    {nothingKept
      ? <Tooltip content={NOTHING_KEPT}><span role="group" aria-label={NOTHING_KEPT} className="inline-flex">{trigger}</span></Tooltip>
      : <Tooltip content={readOnly === READ_ONLY_REASONS.sample ? undefined : readOnly} variant="wrap"><span className="inline-flex">{trigger}</span></Tooltip>}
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
  return <TR><td className="ds-table-cell rounded-none" /><TD colSpan={columns} className="pt-1 pb-4 pl-0">
    <dl className="ds-usage-details !grid-cols-[max-content_minmax(0,1fr)] [overflow-wrap:anywhere]">{recordEvidence(row).map(({ key, value }) => <Fragment key={key}>
      <dt className="text-ui-muted">{key}</dt><dd className="m-0 !whitespace-normal">{value}</dd>
    </Fragment>)}</dl>
    <div className="-ml-2 mt-3 flex gap-1">
      {onOpenRun && <Button variant="ghost" size="sm" className="aria-disabled:opacity-45" aria-disabled={stale} iconAfter={<ArrowUpRight aria-hidden className={dsIcon.md} />} onClick={() => {
        if (!stale) onOpenRun(row.link.runId, row.link.partitionDay ?? searchPartitionDay(new Date(row.queuedAt)));
      }}>Open Logs</Button>}
      <CopyRunId runId={row.runId} />
    </div>
  </TD></TR>;
}

type RowColumns = { day: boolean; workflow: string | undefined };

function PersonCell({ row, records, open }: { row: DailyRecord; records: number; open: boolean }) {
  const { identity, tone } = recordTitle(row);
  const several = records > 1;
  return <TH scope="rowgroup" rowSpan={0} data-several={several || open || undefined} data-group={several || undefined} className="ds-table-held records-person w-1/3 [overflow-wrap:anywhere]"
    onClick={several ? event => event.stopPropagation() : undefined}><span className={tone}>{identity}</span></TH>;
}

function RecordRow({ row, name, records, columns, evidence }: { row: DailyRecord; name: string | undefined; records: number; columns: RowColumns; evidence: { stale: boolean; onOpenRun?: OpenRun } }) {
  const [open, setOpen] = useState(false);
  const { day, workflow } = columns;
  const { identity, job } = recordTitle(row);
  return <>
    <TR interactive open={open} onClick={() => setOpen(!open)}>
      {records > 0 && <PersonCell row={row} records={records} open={open} />}
      <TableMark className="pl-2"><IconButton size="xs" label={`${open ? "Hide" : "Show"} evidence for ${name}`} aria-expanded={open}
        icon={<ChevronRight aria-hidden className={`size-4 transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`} />}
        onClick={event => {
          event.stopPropagation();
          setOpen(!open);
        }} /></TableMark>
      <TD className="whitespace-nowrap tabular-nums">{records === 0 && <span className="sr-only">{identity}, </span>}{job}</TD>
      {workflow !== undefined && <TD className="whitespace-nowrap">{workflow}</TD>}
      {day && <TD className="whitespace-nowrap tabular-nums">{formatCalendarDate(row.day)}</TD>}
      <TD><TableStatus status={RESULT_STATUS[row.outcome]}>{DAILY_RECORD_RESULT_LABELS[row.outcome]}
        {row.attempt > 1 && <span className="tabular-nums text-ui-muted">Attempt {row.attempt}</span>}</TableStatus></TD>
    </TR>
    {open && <RecordEvidence row={row} columns={2 + Number(workflow !== undefined) + Number(day)} {...evidence} />}
  </>;
}

function RecordsSummary({ value, stale }: { value: RecordsValue; stale: boolean }) {
  const { totals } = value;
  const exceptions = identityExceptions(totals);
  const count = exceptions.reduce((sum, { records }) => sum + records, 0);
  return <div className="flex min-h-6 flex-wrap items-center gap-x-1.5 text-body text-ui-secondary">
    <span role="status">{stale && "Previous result · "}{totals.records} {totals.records === 1 ? "record" : "records"} · {totals.distinctPeople} {totals.distinctPeople === 1 ? "person" : "people"}</span>
    {count > 0 && <><span aria-hidden>·</span><Popover><PopoverTrigger asChild>
      <Button variant="ghost" size="sm" className="-ml-1.5" icon={<AlertTriangle aria-hidden className={`${dsIcon.sm} text-ui-warning`} />}>{count} not fully identified</Button>
    </PopoverTrigger><PopoverContent title="Not fully identified" hideTitle hideClose width="sm" className="p-3">
      <KeyValueList items={exceptions.map(({ label, records }) => ({ key: label, value: records }))} />
    </PopoverContent></Popover></>}
  </div>;
}

function RecordsPager({ model, value }: { model: DailyRecordsViewModel; value: RecordsValue }) {
  const { offset, nextOffset, rows, totals } = value;
  if (offset === 0 && nextOffset === null) return null;
  const locked = isStale(model.snapshot) || model.snapshot.exporting;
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

function RecordsFrame({ children }: { children: ReactNode }) {
  const { scrolls, frame } = useSidewaysScroll();
  return <TableScroll ref={frame} region={scrolls ? "Record rows" : undefined} className={`records-frame ${scrolls ? `max-h-[min(70vh,640px)] overflow-y-auto ${dsFocus}` : "overflow-visible"}`}>
    <Table label="Daily record worksheet" on="page">{children}</Table>
  </TableScroll>;
}

function RecordsTable({ model, value, onOpenRun }: { model: DailyRecordsViewModel; value: RecordsValue; onOpenRun?: OpenRun }) {
  const { selection, workflows } = value;
  const groups = recordGroups(groupRecordPage(value.rows));
  if (groups.length === 0) return <div role="status"><EmptyState className="min-h-[60vh]"
    icon={<ClipboardList aria-hidden className="size-6 text-ui-muted" />} title={emptyRecordsTitle(value, model.today)} /></div>;
  const names = evidenceNames(groups.flat());
  const range = selection.from !== selection.to;
  const evidence = { stale: isStale(model.snapshot), onOpenRun };
  return <>
    <RecordsSummary value={value} stale={evidence.stale} />
    <RecordsFrame key={value.offset}>
      <THead><TR><TH className="ds-table-held">Person</TH><TH className="ds-table-mark pl-2"><span className="sr-only">Evidence</span></TH>
        <TH>Job</TH>{!selection.workflow && <TH>Workflow</TH>}{range && <TH>Day</TH>}<TH>Result</TH></TR></THead>
      {groups.map(rows => <TBody key={rows[0]?.id}>
        {rows.map((row, index) => <RecordRow key={row.id} row={row} name={names.get(row.id)} records={index === 0 ? rows.length : 0} evidence={evidence} columns={{ day: range,
          workflow: selection.workflow ? undefined : workflows.find(workflow => workflow.workflowId === row.workflowId)?.label ?? UNAVAILABLE_WORKFLOW_LABEL }} />)}
      </TBody>)}
    </RecordsFrame>
    <RecordsPager model={model} value={value} />
  </>;
}

function RecordsSkeleton() {
  return <LoadingRegion label="Loading records"><span className="sr-only">Loading records…</span><div aria-hidden><Table label="Records loading" on="page">
    <THead><TR><TH>Person</TH><TH>Job</TH><TH>Workflow</TH><TH>Result</TH></TR></THead>
    <TBody><TableSkeleton columns={4} rows={8} /></TBody>
  </Table></div></LoadingRegion>;
}

function UnreadableRecordsFailure({ failure, metadata, exporting, retry }: {
  failure: Extract<NonNullable<DailyRecordsViewModel["snapshot"]["failure"]>, { kind: "unreadable" }>;
  metadata: DailyRecordsViewModel["metadata"]; exporting?: boolean; retry: () => void;
}) {
  const { run, label } = useUnreadableRun(failure, metadata);
  return <FailureNotice sentence={`Could not ${exporting ? "export" : "load"} records for run ${run}${label ? ` (${label})` : ""}.`} empty={!exporting} detail="Open that run’s Logs."
    action={{ label: exporting ? "Refresh selection" : "Retry", onClick: retry }} />;
}

function RecordsFailure({ failure, metadata, exporting, retry }: {
  failure: NonNullable<DailyRecordsViewModel["snapshot"]["failure"]>; metadata: DailyRecordsViewModel["metadata"];
  exporting?: boolean; retry: () => void;
}) {
  if (failure.kind === "unreadable") return <UnreadableRecordsFailure failure={failure} metadata={metadata} exporting={exporting} retry={retry} />;
  const { sentence, action } = failureText(failure, exporting === true);
  if (exporting && failure.kind !== "stale") return <Notice tone="warning" title={sentence} />;
  return <FailureNotice empty={!exporting} className={exporting ? undefined : "min-h-[calc(100vh-14rem)]"} sentence={sentence} action={action === undefined ? undefined : { label: action, onClick: retry }} />;
}

export function DailyRecords({ onOpenRun }: { onOpenRun?: OpenRun }) {
  const section = useRef<HTMLElement>(null);
  const model = useDailyRecords(section);
  const { snapshot, metadata, query, valid } = model;
  const retry = () => {
    section.current?.focus();
    model.retry();
  };
  return <div className="hub-sheets-library settings-compact-page min-w-0"><PageTop><PageHeading title="Records" /></PageTop><section ref={section} tabIndex={-1}
    aria-label="Daily records" className="settings-compact-page ds-table-list !gap-3 min-w-0 scroll-mt-4">
    <RecordsToolbar model={model} />
    {!valid && <FailureNotice sentence={query.from && query.to ? "Select up to 31 consecutive days in order." : "Choose both dates."} />}
    {snapshot.failure && <RecordsFailure failure={snapshot.failure} metadata={metadata} retry={retry} />}
    {snapshot.exportFailure && <RecordsFailure failure={snapshot.exportFailure} metadata={metadata} exporting retry={retry} />}
    {snapshot.exporting && <p role="status" className="sr-only">Preparing download…</p>}
    {!snapshot.failure && (snapshot.value ? <RecordsTable model={model} value={snapshot.value} onOpenRun={onOpenRun} /> : snapshot.loading && <RecordsSkeleton />)}
  </section></div>;
}

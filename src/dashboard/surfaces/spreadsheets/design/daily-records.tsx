import { Fragment, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, ArrowUpRight, ChevronDown, ChevronRight } from "lucide-react";
import {
  Button, ChoicePicker, DateInput, DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger, EmptyState,
  FailureNotice, IconButton, KeyValueList, Popover, PopoverContent, PopoverTrigger, Spinner, StatusDot,
} from "../../../ds/ui.js";
import { dsFocus, dsIcon } from "../../../ds/theme/tokens.js";
import { DAILY_RECORD_RESULT_LABELS, DailyRecordSchema, DAILY_RECORDS_PAGE_SIZE, type DailyRecord } from "../../../../models/dashboard/daily-records.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/queue-fields.js";
import { WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { formatCalendarDate } from "../../../lib/date-format.js";
import { LoadingRegion, SkeletonText } from "../../shared/loading/loading.js";
import { useDashboardCommandBinding } from "../../../state/client-context-model.js";
import { READ_ONLY_REASONS } from "../../../state/dashboard-access-model.js";
import { canExportRecords, failureText } from "./daily-records-read.js";
import { groupRecordPage, useDailyRecords, useSidewaysScroll, useUnreadableRun, type DailyRecordsViewModel } from "./daily-records-model.js";
import {
  coverageLabel, evidenceNames, exportGroups, groupCount, identityExceptions,
  outsideCoverage, recordEvidence, recordTitle, isStale, RESULT_STATUS, RESULTS, recordGroups, useRecordDates,
} from "./daily-records-presentation.js";

type OpenRun = (runId: string, day: string) => void;
type RecordsValue = NonNullable<DailyRecordsViewModel["snapshot"]["value"]>;

function RecordDateFields({ dates: { draft, problem, range, edit, finish } }: { dates: ReturnType<typeof useRecordDates> }) {
  if (!draft) return null;
  return <>
    <div role="group" aria-label="Custom dates" className="record-dates flex items-center gap-2">
      <DateInput name="from" label={{ text: "Start", inline: true }} value={draft.from} range={range}
        onChange={from => edit({ ...draft, from })} text={{ onCommit: from => finish({ ...draft, from }) }} />
      <DateInput name="to" label={{ text: "End", inline: true }} value={draft.to} range={range}
        onChange={to => edit({ ...draft, to })} text={{ onCommit: to => finish({ ...draft, to }) }} />
    </div>
    <p role="status" className={problem ? "m-0 basis-full text-[12px] leading-4 text-ui-secondary" : "sr-only"}>{problem}</p>
  </>;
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
  return <div className="ds-toolbar-row flex items-start gap-2"><div className="records-choices flex min-w-0 flex-1 flex-wrap items-center gap-2">
    <ChoicePicker hideLabel label="Workflow" value={query.workflow ?? ""} options={options}
      onChange={value => change({ workflow: value === "" ? undefined : WorkflowIdSchema.parse(value) })} />
    <ChoicePicker hideLabel label="Dates" className="min-w-[136px]" value={dates.value} options={dates.options} onChange={dates.choose} />
    <ChoicePicker hideLabel label="Result" value={query.outcome ?? ""} options={RESULTS}
      onChange={value => change({ outcome: value === "" ? undefined : DailyRecordSchema.shape.outcome.parse(value) })} />
    <RecordDateFields dates={dates} />
  </div><div className="self-start"><RecordExport model={model} /></div></div>;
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
  const { snapshot: { exporting }, readOnly } = model;
  return <DropdownMenu>
    <span className="inline-flex" title={readOnly === READ_ONLY_REASONS.sample ? undefined : readOnly}>
      <DropdownMenuTrigger asChild>
        <Button className="ds-menu-trigger" disabled={exporting || readOnly !== undefined}
          iconAfter={exporting ? <Spinner /> : <ChevronDown aria-hidden className={dsIcon.md} />}>Export</Button>
      </DropdownMenuTrigger>
    </span>
    <DropdownMenuContent align="end" aria-label="Export records" className="min-w-[220px]"><ExportChoices model={model} /></DropdownMenuContent>
  </DropdownMenu>;
}

function CopyRunId({ runId }: { runId: string }) {
  const [result, setResult] = useState("Copy run ID");
  return <Button variant="ghost" size="sm" aria-live="polite" onClick={() => {
    navigator.clipboard.writeText(runId).then(() => setResult("Copied"), () => setResult("Couldn't copy"));
  }}>{result}</Button>;
}

function RecordEvidence({ row, columns, onOpenRun, stale }: { row: DailyRecord; columns: number; onOpenRun?: OpenRun; stale: boolean }) {
  return <tr data-open><td /><td colSpan={columns} className="!h-auto !pl-0 !pt-1 !pb-4">
    <dl className="!grid-cols-[max-content_minmax(0,1fr)_max-content_minmax(0,1fr)] [overflow-wrap:anywhere]">{recordEvidence(row).map(({ key, value }) => <Fragment key={key}>
      <dt className="text-ui-muted">{key}</dt><dd className="m-0">{value}</dd>
    </Fragment>)}</dl>
    <div className="-ml-2 mt-3 flex gap-1">
      {onOpenRun && <Button variant="ghost" size="sm" className="aria-disabled:opacity-45" aria-disabled={stale} iconAfter={<ArrowUpRight aria-hidden className={dsIcon.md} />} onClick={() => {
        if (!stale) onOpenRun(row.link.runId, row.link.partitionDay ?? searchPartitionDay(new Date(row.queuedAt)));
      }}>Open Logs</Button>}
      <CopyRunId runId={row.runId} />
    </div>
  </td></tr>;
}

type RowColumns = { grouped: boolean; day: boolean; workflow: string | undefined };

function RecordRow({ row, name, columns, evidence }: { row: DailyRecord; name: string | undefined; columns: RowColumns; evidence: { stale: boolean; onOpenRun?: OpenRun } }) {
  const [open, setOpen] = useState(false);
  const { grouped, day, workflow } = columns;
  const { identity, tone, job } = recordTitle(row);
  return <>
    <tr className={`cursor-pointer ${open ? "!border-b-0" : ""}`} data-open={open || undefined} onClick={() => setOpen(!open)}>
      <td className="ds-usage-chevron"><IconButton size="xs" label={`${open ? "Hide" : "Show"} evidence for ${name}`} aria-expanded={open}
        icon={<ChevronRight aria-hidden className={`size-5 transition-transform motion-reduce:transition-none ${open ? "rotate-90" : ""}`} />}
        onClick={event => {
          event.stopPropagation();
          setOpen(!open);
        }} /></td>
      {!grouped && <td className={`min-w-[200px] !pl-0 [overflow-wrap:anywhere] ${tone}`}>{identity}</td>}
      <td className={`whitespace-nowrap tabular-nums ${grouped ? "!pl-0" : ""}`}>{grouped && <span className="sr-only">{identity}, </span>}{job}</td>
      {workflow !== undefined && <td className="whitespace-nowrap">{workflow}</td>}
      {day && <td className="whitespace-nowrap tabular-nums">{formatCalendarDate(row.day)}</td>}
      <td><span className="flex items-center gap-2 whitespace-nowrap"><StatusDot status={RESULT_STATUS[row.outcome]} />{DAILY_RECORD_RESULT_LABELS[row.outcome]}
        {row.attempt > 1 && <span className="text-caption tabular-nums text-ui-muted">Attempt {row.attempt}</span>}</span></td>
    </tr>
    {open && <RecordEvidence row={row} columns={3 - Number(grouped) + Number(workflow !== undefined) + Number(day)} {...evidence} />}
  </>;
}

function GroupLine({ rows, count, span }: { rows: readonly DailyRecord[]; count: string; span: number }) {
  const [row] = rows;
  if (!row) return null;
  const { identity, tone } = recordTitle(row);
  return <tr className="records-group"><th scope="rowgroup" colSpan={span} className="!h-9 [overflow-wrap:anywhere]">
    <span className={`text-body ${tone}`}>{identity}</span>
    <span className="ml-2 tabular-nums text-ui-muted">{count}</span>
  </th></tr>;
}

function RecordsSummary({ value, stale }: { value: RecordsValue; stale: boolean }) {
  const { totals, coverage, selection } = value;
  const exceptions = identityExceptions(totals);
  const count = exceptions.reduce((sum, { records }) => sum + records, 0);
  return <div className="flex min-h-6 flex-wrap items-center gap-x-1.5 text-body text-ui-secondary">
    <span role="status">{stale && "Previous result · "}{totals.records} {totals.records === 1 ? "record" : "records"} · {totals.distinctPeople} {totals.distinctPeople === 1 ? "person" : "people"}
      {outsideCoverage(coverage, selection) && ` · ${coverageLabel(coverage)}`}</span>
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
  return <div ref={frame} {...scrolls && { tabIndex: 0, role: "region", "aria-label": "Record rows" }}
    className={`records-frame ds-table-list-frame ds-usage-table ${scrolls ? `max-h-[min(70vh,640px)] ${dsFocus}` : "!overflow-clip"}`}>
    <table aria-label="Daily record worksheet">{children}</table>
  </div>;
}

function RecordsTable({ model, value, onOpenRun }: { model: DailyRecordsViewModel; value: RecordsValue; onOpenRun?: OpenRun }) {
  const { selection, coverage, workflows } = value;
  const groups = recordGroups(groupRecordPage(value.rows));
  if (groups.length === 0) return <div role="status"><EmptyState title={coverage.firstDay ? "No records match this selection." : "No retained records yet"} description={coverage.firstDay ? coverageLabel(coverage) : undefined} /></div>;
  const names = evidenceNames(groups.flat());
  const range = selection.from !== selection.to;
  const evidence = { stale: isStale(model.snapshot), onOpenRun };
  const grouped = groups.some(group => group.length > 1);
  const span = 4 - Number(grouped) + Number(!selection.workflow) + Number(range);
  return <>
    <RecordsSummary value={value} stale={evidence.stale} />
    <RecordsFrame key={value.offset}>
      <thead><tr><th scope="col" className="ds-usage-chevron"><span className="sr-only">Evidence</span></th>{!grouped && <th scope="col" className="!pl-0">Person</th>}
        <th scope="col" className={grouped ? "!pl-0" : ""}>Job</th>{!selection.workflow && <th scope="col">Workflow</th>}{range && <th scope="col">Day</th>}<th scope="col">Result</th></tr></thead>
      {groups.map(rows => <tbody key={rows[0]?.id}>
        {grouped && <GroupLine rows={rows} span={span} count={groupCount(rows, value)} />}
        {rows.map(row => <RecordRow key={row.id} row={row} name={names.get(row.id)} evidence={evidence} columns={{ grouped, day: range,
          workflow: selection.workflow ? undefined : workflows.find(workflow => workflow.workflowId === row.workflowId)?.label ?? UNAVAILABLE_WORKFLOW_LABEL }} />)}
      </tbody>)}
    </RecordsFrame>
    <RecordsPager model={model} value={value} />
  </>;
}

function RecordsSkeleton() {
  return <LoadingRegion label="Loading records"><span className="sr-only">Loading records…</span><div aria-hidden className="ds-table-list-frame">
    {Array.from({ length: 8 }, (_, row) => <div key={row} className="flex h-[41px] items-center gap-8 border-b border-ui-stroke px-4 text-control last:border-b-0">
      <SkeletonText className={row % 2 ? "w-1/4" : "w-1/3"} /><SkeletonText className="w-1/5" /><SkeletonText className="ml-auto w-16" /></div>)}
  </div></LoadingRegion>;
}

function UnreadableRecordsFailure({ failure, metadata, exporting, retry }: {
  failure: Extract<NonNullable<DailyRecordsViewModel["snapshot"]["failure"]>, { kind: "unreadable" }>;
  metadata: DailyRecordsViewModel["metadata"]; exporting?: boolean; retry: () => void;
}) {
  const { run, label } = useUnreadableRun(failure, metadata);
  return <FailureNotice sentence={`Couldn’t ${exporting ? "export" : "load"} records for run ${run}${label ? ` (${label})` : ""}.`} detail="Open that run’s Logs."
    action={{ label: exporting ? "Refresh selection" : "Retry", onClick: retry }} />;
}

function RecordsFailure({ failure, metadata, exporting, retry }: {
  failure: NonNullable<DailyRecordsViewModel["snapshot"]["failure"]>; metadata: DailyRecordsViewModel["metadata"];
  exporting?: boolean; retry: () => void;
}) {
  if (failure.kind === "unreadable") return <UnreadableRecordsFailure failure={failure} metadata={metadata} exporting={exporting} retry={retry} />;
  const { sentence, action } = failureText(failure, exporting === true);
  return <FailureNotice sentence={sentence} action={action === undefined ? undefined : { label: action, onClick: retry }} />;
}

export function DailyRecords({ onOpenRun }: { onOpenRun?: OpenRun }) {
  const section = useRef<HTMLElement>(null);
  const model = useDailyRecords(section);
  const { snapshot, metadata, query, valid } = model;
  const retry = () => {
    section.current?.focus();
    model.retry();
  };
  return <section ref={section} tabIndex={-1} aria-label="Daily records" className="hub-sheets-library settings-compact-page ds-table-list !gap-3 min-w-0 scroll-mt-4">
    <RecordsToolbar model={model} />
    {!valid && <FailureNotice sentence={query.from && query.to ? "Select up to 31 consecutive days in order." : "Choose both dates."} />}
    {snapshot.failure && <RecordsFailure failure={snapshot.failure} metadata={metadata} retry={retry} />}
    {snapshot.exportFailure && <RecordsFailure failure={snapshot.exportFailure} metadata={metadata} exporting retry={retry} />}
    {snapshot.exporting && <p role="status" className="sr-only">Preparing download…</p>}
    {snapshot.value ? <RecordsTable model={model} value={snapshot.value} onOpenRun={onOpenRun} /> : snapshot.loading && <RecordsSkeleton />}
  </section>;
}

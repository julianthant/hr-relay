import { useRef, useState } from "react";
import { Button, ChoicePicker, FailureNotice, Field, Input, Table, TBody, TD, TH, THead, TR } from "../../../ds/ui.js";
import { dsFocus } from "../../../ds/theme/tokens.js";
import {
  DAILY_RECORD_ACTION_LABELS, DAILY_RECORD_RESULT_LABELS, DAILY_RECORDS_EXPORT_EMPTY, DailyRecordSchema, DAILY_RECORDS_PAGE_SIZE, type DailyRecord,
} from "../../../../models/dashboard/daily-records.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../models/dashboard/queue-fields.js";
import { WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { PACIFIC_TIME_ZONE, searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { formatCalendarDate, formatDayTime } from "../../../lib/date-format.js";
import { runDisplayId } from "../../shared/status/run-display-model.js";
import { SYSTEM_NAME } from "../../../../models/dashboard/status-vocabulary.js";
import { useDashboardCommandBinding } from "../../../state/client-context-model.js";
import { canExportRecords } from "./daily-records-read.js";
import { groupRecordPage, monthDays, recordIdentityLabel, recordJobLabel, recordWorksheets, useDailyRecords, type DailyRecordsViewModel } from "./daily-records-model.js";

type OpenRun = (runId: string, day: string) => void;

function RecordFilters({ model }: { model: DailyRecordsViewModel }) {
  const { query, metadata, change } = model;
  const bootstrap = useDashboardCommandBinding()?.authority.epoch.bootstrap.workflows;
  const workflows = metadata?.workflows ?? [];
  const workflowOptions = [{ value: "", label: "All workflows" }, ...workflows.map(workflow => ({
    value: workflow.workflowId, label: workflow.label,
  }))];
  if (query.workflow && !workflows.some(workflow => workflow.workflowId === query.workflow)) {
    const label = metadata ? UNAVAILABLE_WORKFLOW_LABEL
      : bootstrap?.find(workflow => workflow.id === query.workflow)?.label ?? "Selected workflow";
    workflowOptions.push({ value: query.workflow, label });
  }
  const { sheet, sheets } = recordWorksheets(model);
  return <div className="sv2-card grid gap-3 border border-ui-stroke bg-[var(--ds-card-bg)] p-4">
    <div className="flex flex-wrap items-end gap-3">
      <ChoicePicker label="Workflow workbook" value={query.workflow ?? ""} options={workflowOptions}
        onChange={value => change({ workflow: value === "" ? undefined : WorkflowIdSchema.parse(value) })} />
      <Field label="Worksheet month">
        <Input type="month" max="9999-12" value={query.month} onChange={event => {
          const month = event.target.value;
          const day = monthDays(month)[0];
          change({ month, ...(day ? { from: day, to: day } : {}) });
        }} />
      </Field>
      <ChoicePicker label="Daily worksheet" value={sheet} options={sheet ? sheets : [{ value: "", label: "Date range" }, ...sheets]}
        onChange={value => {
          if (value) change({ from: value, to: value });
        }} />
    </div>
    <div className="flex flex-wrap items-end gap-3">
      <Field label="From (Pacific)">
        <Input type="date" max="9999-12-31" value={query.from} onChange={event => change({ from: event.target.value, month: event.target.value.slice(0, 7) })} />
      </Field>
      <Field label="To (Pacific)">
        <Input type="date" max="9999-12-31" value={query.to} onChange={event => change({ to: event.target.value })} />
      </Field>
      <ChoicePicker label="Result" value={query.outcome ?? ""} options={[{ value: "", label: "All results" },
        ...DailyRecordSchema.shape.outcome.options.map(value => ({ value, label: DAILY_RECORD_RESULT_LABELS[value] }))]}
        onChange={value => change({ outcome: value === "" ? undefined : DailyRecordSchema.shape.outcome.parse(value) })} />
      <Button className="ml-auto" onClick={model.showToday}>Today (Pacific)</Button>
    </div>
  </div>;
}

function RecordEvidence({ row, onOpenRun, stale }: { row: DailyRecord; onOpenRun?: OpenRun; stale: boolean }) {
  const [open, setOpen] = useState(false);
  const timestamp = (value: string | null) => value ? formatDayTime(value, PACIFIC_TIME_ZONE) : "Unavailable";
  return <div className="flex flex-col items-start gap-1">
    <Button variant="ghost" size="sm" className="-ml-2 -mt-1" aria-expanded={open} onClick={() => setOpen(!open)}>Evidence · attempt {row.attempt}</Button>
    {open && <dl className="grid gap-1 text-body break-words">
      <dt>Run</dt><dd className="break-all">{row.runId}</dd>
      {row.parentRunId && <><dt>Parent run</dt><dd className="break-all">{row.parentRunId}</dd></>}
      {row.retryOfRunId && <><dt>Retry of run</dt><dd className="break-all">{row.retryOfRunId}</dd></>}
      <dt>Item</dt><dd className="break-all">{row.itemId}</dd>
      <dt>Identity</dt><dd>{recordIdentityLabel(row)}</dd>
      <dt>Job</dt><dd>{recordJobLabel(row)}</dd>
      <dt>Document</dt><dd>{row.identityRestricted ? "Unavailable" : row.document ?? "Unavailable"}</dd>
      <dt>Queued (Pacific)</dt><dd>{timestamp(row.queuedAt)}</dd>
      <dt>Finished (Pacific)</dt><dd>{timestamp(row.finishedAt)}</dd>
      <dt>Action evidence</dt><dd>{row.action ? `${SYSTEM_NAME[row.action.system]} · ${DAILY_RECORD_ACTION_LABELS[row.action.completion]} · ${timestamp(row.action.at)}` : "Unavailable"}</dd>
    </dl>}
    {onOpenRun && <Button variant="ghost" size="sm" className="-ml-2 aria-disabled:opacity-45" aria-disabled={stale} onClick={() => {
      if (!stale) onOpenRun(row.link.runId, row.link.partitionDay ?? searchPartitionDay(new Date(row.queuedAt)));
    }}>Open Logs</Button>}
  </div>;
}

function RecordTotals({ value, stale }: { value: NonNullable<DailyRecordsViewModel["snapshot"]["value"]>; stale: boolean }) {
  const { totals, rows, offset, coverage } = value;
  return <div className="grid min-w-0 flex-1 basis-80 gap-2">
    <div role="status" className="text-body text-ui-secondary">
      <strong className="text-control font-medium text-ui-primary">{stale && "Previous result · "}{totals.records} {totals.records === 1 ? "record" : "records"} ·{" "}
      {totals.distinctPeople} distinct identified {totals.distinctPeople === 1 ? "person" : "people"}</strong>
      <div>
        {totals.identified} with identified people · {totals.unidentified} unidentified · {totals.restricted} restricted ·{" "}
        {totals.olderFormat} with older evidence · {totals.notVerified} with unverified identity
      </div>
      {rows.length > 0 && <div>{offset + 1}–{offset + rows.length} of {totals.records} · Grouped by workflow and person on this page</div>}
    </div>
    <p className="text-caption text-ui-muted">{coverage.firstDay && coverage.lastDay
      ? `Coverage ${formatCalendarDate(coverage.firstDay)}–${formatCalendarDate(coverage.lastDay)} (Pacific)`
      : "No retained records yet."}</p>
  </div>;
}

function isStale({ loading, failure, exportFailure }: DailyRecordsViewModel["snapshot"]) {
  return loading || Boolean(failure) || exportFailure?.kind === "stale";
}

function RecordsGrid({ model, onOpenRun }: { model: DailyRecordsViewModel; onOpenRun?: OpenRun }) {
  const { value, exporting } = model.snapshot;
  if (!value) return null;
  const { rows, offset, nextOffset, coverage } = value;
  const stale = isStale(model.snapshot);
  const locked = stale || exporting;
  const first = Math.max(0, offset - DAILY_RECORDS_PAGE_SIZE);
  return <div className="flex min-w-0 flex-col gap-2">
    {rows.length === 0 && coverage.firstDay && <p className="text-body text-ui-muted">No records match this selection.</p>}
    {rows.length > 0 && <div role="region" aria-label="Record worksheet cells" tabIndex={0}
      className={`max-h-[min(70vh,640px)] min-w-0 overflow-auto sv2-card border border-ui-stroke ${dsFocus}`}>
      <Table label="Daily record worksheet">
        <THead><TR><TH>Day (Pacific)</TH><TH>Workflow</TH><TH>Person</TH><TH>Job</TH><TH>Result</TH><TH>Attempt and evidence</TH></TR></THead>
        <TBody>{groupRecordPage(rows).map(row => <TR key={row.id} className="[&>td]:align-top">
          <TD>{formatCalendarDate(row.day)}</TD>
          <TD>{value.workflows.find(workflow => workflow.workflowId === row.workflowId)?.label ?? UNAVAILABLE_WORKFLOW_LABEL}</TD>
          <TD className="[overflow-wrap:anywhere]">{recordIdentityLabel(row)}</TD>
          <TD>{row.job && !row.identityRestricted ? recordJobLabel(row) : "—"}</TD>
          <TD>{DAILY_RECORD_RESULT_LABELS[row.outcome]}</TD>
          <TD><RecordEvidence row={row} onOpenRun={onOpenRun} stale={stale} /></TD>
        </TR>)}</TBody>
      </Table>
    </div>}
    {rows.length > 0 && <div className="flex flex-wrap items-center gap-2 text-body">
      <Button size="sm" className="aria-disabled:opacity-45" aria-disabled={locked || offset === 0} onClick={() => {
        if (!locked && offset > 0) model.page(first);
      }}>Previous page</Button>
      <Button size="sm" className="aria-disabled:opacity-45" aria-disabled={locked || nextOffset === null} onClick={() => {
        if (!locked && nextOffset !== null) model.page(nextOffset);
      }}>Next page</Button>
    </div>}
  </div>;
}

function UnreadableRecordsFailure({ failure, metadata, exporting, retry }: {
  failure: Extract<NonNullable<DailyRecordsViewModel["snapshot"]["failure"]>, { kind: "unreadable" }>;
  metadata: DailyRecordsViewModel["metadata"]; exporting?: boolean; retry: () => void;
}) {
  const workflows = useDashboardCommandBinding()?.authority.epoch.bootstrap.workflows;
  const workflow = workflows?.find(candidate => candidate.id === failure.workflow);
  const servedLabel = metadata?.workflows.find(candidate => candidate.workflowId === failure.workflow)?.label;
  const label = workflow?.label ?? (servedLabel === UNAVAILABLE_WORKFLOW_LABEL ? undefined : servedLabel);
  const run = runDisplayId(failure.runId, workflow?.code ?? "");
  return <div role="alert" className="sv2-card flex items-center gap-2.5 border border-ui-stroke p-3 text-body text-ui-secondary">
    <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
      Couldn’t {exporting ? "export" : "load"} records for run {run}{label && ` (${label})`}. Open that run’s Logs.
    </span>
    <Button size="sm" className="shrink-0" onClick={retry}>{exporting ? "Refresh selection" : "Retry"}</Button>
  </div>;
}

function RecordsFailure({ failure, metadata, exporting, retry }: {
  failure: NonNullable<DailyRecordsViewModel["snapshot"]["failure"]>; metadata: DailyRecordsViewModel["metadata"];
  exporting?: boolean; retry: () => void;
}) {
  if (failure.kind === "unreadable") return <UnreadableRecordsFailure failure={failure} metadata={metadata} exporting={exporting} retry={retry} />;
  const action = exporting ? "Refresh selection" : "Retry";
  if (failure.kind === "future") return <FailureNotice sentence="Choose dates through today (Pacific)." />;
  if (failure.kind === "empty") return <FailureNotice sentence={DAILY_RECORDS_EXPORT_EMPTY} />;
  if (failure.kind === "stale") {
    return <FailureNotice sentence="Records changed. Refresh the selection." action={{ label: "Refresh selection", onClick: retry }} />;
  }
  return <FailureNotice sentence={exporting ? "Couldn't download records." : "Couldn't load records."}
    action={{ label: action, onClick: retry }} />;
}

function RecordExports({ model, retry }: { model: DailyRecordsViewModel; retry: () => void }) {
  const [format, setFormat] = useState<"xlsx" | "csv">("xlsx");
  const { snapshot, query, readOnly } = model;
  const workbookDisabled = !canExportRecords(snapshot, "workbook", readOnly);
  const rangeDisabled = !canExportRecords(snapshot, "range", readOnly);
  const dayDisabled = !canExportRecords(snapshot, "day", readOnly);
  const empty = snapshot.value?.totals.records === 0;
  const scope = !query.workflow ? "Choose a workflow to export."
    : "Day and range include all matching pages. Workbook includes all retained dates for the selected workflow and result filter.";
  return <div role="group" aria-label="Export records" className="flex max-w-lg flex-col gap-2">
    <div className="flex flex-wrap items-end gap-2">
      <ChoicePicker label="Export format" value={format} options={[{ value: "xlsx", label: "Excel (.xlsx)" }, { value: "csv", label: "CSV" }]}
        onChange={value => setFormat(value === "csv" ? "csv" : "xlsx")} />
      <Button className="aria-disabled:opacity-45" aria-disabled={dayDisabled} onClick={() => {
        if (!dayDisabled) model.download({ scope: "day", format });
      }}>Export day</Button>
      <Button className="aria-disabled:opacity-45" aria-disabled={rangeDisabled} onClick={() => {
        if (!rangeDisabled) model.download({ scope: "range", format });
      }}>Export range</Button>
      <Button className="aria-disabled:opacity-45" aria-disabled={workbookDisabled} onClick={() => {
        if (!workbookDisabled) model.download({ scope: "workbook", format });
      }}>Export workbook</Button>
    </div>
    <p className="text-caption text-ui-muted">{readOnly ?? scope}</p>
    {!readOnly && query.workflow && empty && <p className="text-caption text-ui-muted">Day and range exports need records that match this selection.</p>}
    {snapshot.exporting && <p role="status" className="text-body">Preparing download…</p>}
    {snapshot.exportFailure && <RecordsFailure failure={snapshot.exportFailure} metadata={model.metadata} exporting retry={retry} />}
  </div>;
}

export function DailyRecords({ onOpenRun }: { onOpenRun?: OpenRun }) {
  const model = useDailyRecords();
  const section = useRef<HTMLElement>(null);
  const { month, from, to } = model.query;
  const invalid = month && from && to ? "Select up to 31 consecutive days in order." : "Choose a month and dates.";
  const { value } = model.snapshot;
  const retry = () => {
    section.current?.focus();
    model.retry();
  };
  return <section ref={section} tabIndex={-1} aria-label="Daily records" className="hub-sheets-library settings-compact-page min-w-0">
    <div className="flex flex-col gap-4">
      <RecordFilters model={model} />
      {!model.valid && <FailureNotice sentence={invalid} />}
      {model.snapshot.loading && <p role="status" className="text-body text-ui-muted">Loading records…</p>}
      {model.snapshot.failure && <RecordsFailure failure={model.snapshot.failure} metadata={model.metadata} retry={retry} />}
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        {value && <RecordTotals value={value} stale={isStale(model.snapshot)} />}
        <RecordExports model={model} retry={retry} />
      </div>
      <RecordsGrid model={model} onOpenRun={onOpenRun} />
    </div>
  </section>;
}

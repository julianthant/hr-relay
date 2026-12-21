import { useState } from "react";
import { Button, ChoicePicker, FailureNotice, Input, PageHeading, Table, TBody, TD, TH, THead, TR } from "../../../ds/ui.js";
import { dsFocus } from "../../../ds/theme/tokens.js";
import { DailyRecordOutcomeSchema, DAILY_RECORDS_PAGE_SIZE, type DailyRecord } from "../../../../models/dashboard/daily-records.js";
import { WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { PACIFIC_TIME_ZONE, searchPartitionDay } from "../../../../models/dashboard/search-calendar.js";
import { formatCalendarDate, formatDayTime } from "../../../lib/date-format.js";
import { monthDays, recordIdentityLabel, useDailyRecords, type DailyRecordsViewModel } from "./daily-records-model.js";

type OpenRun = (runId: string, day: string) => void;

function RecordFilters({ model }: { model: DailyRecordsViewModel }) {
  const { query, metadata, change } = model;
  const workflows = metadata?.workflows ?? [];
  const selected = workflows.find(workflow => workflow.workflowId === query.workflow);
  const workflowOptions = [{ value: "", label: "All workflows" }, ...workflows.map(workflow => ({
    value: workflow.workflowId, label: workflow.label,
  }))];
  if (query.workflow && !selected) workflowOptions.push({ value: query.workflow, label: query.workflow });
  const days = monthDays(query.month);
  const { value, loading, failed } = model.snapshot;
  const currentWorkbook = !loading && !failed && value?.month === query.month
    ? value.workflows.find(workflow => workflow.workflowId === query.workflow) : undefined;
  const sheets = days.map(day => {
    const count = currentWorkbook?.days.find(sheet => sheet.day === day)?.records;
    const label = formatCalendarDate(day);
    return { value: day, label: count === undefined ? label : `${label} (${count} retained ${count === 1 ? "run" : "runs"})` };
  });
  const sheet = query.from === query.to && days.includes(query.from) ? query.from : "";
  return <div className="flex flex-col gap-3">
    <div className="flex flex-wrap items-end gap-2">
      <ChoicePicker label="Workflow workbook" value={query.workflow ?? ""} options={workflowOptions}
        onChange={value => change({ workflow: value === "" ? undefined : WorkflowIdSchema.parse(value) })} />
      <label className="flex flex-col gap-1 text-caption">Worksheet month
        <Input type="month" value={query.month} onChange={event => {
          const month = event.target.value;
          const day = monthDays(month)[0];
          change({ month, ...(day ? { from: day, to: day } : {}) });
        }} />
      </label>
      <ChoicePicker label="Daily worksheet" value={sheet} options={sheet ? sheets : [{ value: "", label: "Date range" }, ...sheets]}
        onChange={value => { if (value) change({ from: value, to: value }); }} />
    </div>
    <div className="flex flex-wrap items-end gap-2">
      <label className="flex flex-col gap-1 text-caption">From (Pacific)
        <Input type="date" value={query.from} onChange={event => change({ from: event.target.value, month: event.target.value.slice(0, 7) })} />
      </label>
      <label className="flex flex-col gap-1 text-caption">To (Pacific)
        <Input type="date" value={query.to} onChange={event => change({ to: event.target.value })} />
      </label>
      <ChoicePicker label="Outcome" value={query.outcome ?? ""} options={[{ value: "", label: "All outcomes" },
        ...DailyRecordOutcomeSchema.options.map(value => ({ value, label: value.replaceAll("-", " ") }))]}
        onChange={value => change({ outcome: value === "" ? undefined : DailyRecordOutcomeSchema.parse(value) })} />
      {metadata && <Button size="sm" onClick={() => change({ month: metadata.today.slice(0, 7), from: metadata.today, to: metadata.today })}>Today (Pacific)</Button>}
    </div>
  </div>;
}

function RecordEvidence({ row, onOpenRun, stale }: { row: DailyRecord; onOpenRun?: OpenRun; stale: boolean }) {
  const [open, setOpen] = useState(false);
  const timestamp = (value: string | null) => value ? formatDayTime(value, PACIFIC_TIME_ZONE) : "Unavailable";
  return <div className="flex flex-col items-start gap-1">
    <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>Evidence · attempt {row.attempt}</Button>
    {open && <dl className="grid gap-1 text-body break-words">
      <dt>Run</dt><dd className="break-all">{row.runId}</dd>
      {row.parentRunId && <><dt>Parent run</dt><dd className="break-all">{row.parentRunId}</dd></>}
      <dt>Item</dt><dd className="break-all">{row.itemId}</dd>
      <dt>Identity</dt><dd>{recordIdentityLabel(row)}</dd>
      <dt>Job</dt><dd>{row.job ?? "Unavailable"}</dd>
      <dt>Document</dt><dd>{row.document ?? "Unavailable"}</dd>
      <dt>Queued (Pacific)</dt><dd>{timestamp(row.queuedAt)}</dd>
      <dt>Finished (Pacific)</dt><dd>{timestamp(row.finishedAt)}</dd>
      <dt>Action evidence</dt><dd>{row.action ? `${row.action.system} · ${row.action.completion} · ${timestamp(row.action.at)}` : "Unavailable"}</dd>
    </dl>}
    {onOpenRun && <Button variant="ghost" size="sm" className="aria-disabled:opacity-45" aria-disabled={stale} onClick={() => {
      if (!stale) onOpenRun(row.link.runId, row.link.partitionDay ?? searchPartitionDay(new Date(row.queuedAt)));
    }}>Open Logs</Button>}
  </div>;
}

function RecordsGrid({ model, onOpenRun }: { model: DailyRecordsViewModel; onOpenRun?: OpenRun }) {
  const { value, loading, failed } = model.snapshot;
  if (!value) return null;
  const { totals, rows, offset, nextOffset, coverage } = value;
  const stale = loading || failed === true;
  return <div className="flex flex-col gap-2">
    <div role="status" className="text-body text-ui-secondary">
      {stale && "Previous result · "}{totals.records} {totals.records === 1 ? "record" : "records"} ·{" "}
      {totals.distinctPeople} distinct {totals.distinctPeople === 1 ? "person" : "people"} · {totals.unidentified} unidentified
    </div>
    <p className="text-caption text-ui-muted">{coverage.firstDay && coverage.lastDay
      ? `Coverage: ${formatCalendarDate(coverage.firstDay)}–${formatCalendarDate(coverage.lastDay)} (Pacific)`
      : "No history coverage reported."}</p>
    {rows.length === 0 ? <p className="text-body text-ui-muted">No records match this selection.</p>
      : <div role="region" aria-label="Record worksheet cells" tabIndex={0} className={`max-h-[min(70vh,640px)] overflow-auto sv2-card border border-ui-stroke ${dsFocus}`}>
        <Table label="Daily record worksheet"><THead><TR><TH>Day (Pacific)</TH><TH>Workflow</TH><TH>Person</TH><TH>Outcome</TH><TH>Attempt and evidence</TH></TR></THead>
          <TBody>{rows.map(row => <TR key={row.id}>
            <TD>{formatCalendarDate(row.day)}</TD>
            <TD>{value.workflows.find(workflow => workflow.workflowId === row.workflowId)?.label ?? row.workflowId}</TD>
            <TD className="break-words">{recordIdentityLabel(row)}</TD>
            <TD>{row.outcome.replaceAll("-", " ")}</TD>
            <TD><RecordEvidence row={row} onOpenRun={onOpenRun} stale={stale} /></TD>
          </TR>)}</TBody>
        </Table>
      </div>}
    <div className="flex items-center gap-2 text-body">
      <span>{rows.length ? `${offset + 1}–${offset + rows.length} of ${totals.records}` : "0 records on this page"}</span>
      <Button size="sm" className="aria-disabled:opacity-45" aria-disabled={stale || offset === 0} onClick={() => { if (!stale && offset > 0) model.page(Math.max(0, offset - DAILY_RECORDS_PAGE_SIZE)); }}>Previous page</Button>
      <Button size="sm" className="aria-disabled:opacity-45" aria-disabled={stale || nextOffset === null} onClick={() => { if (!stale && nextOffset !== null) model.page(nextOffset); }}>Next page</Button>
    </div>
  </div>;
}

function RecordExports({ model }: { model: DailyRecordsViewModel }) {
  const [format, setFormat] = useState<"xlsx" | "csv">("xlsx");
  const { snapshot, query, readOnly } = model;
  const disabled = Boolean(readOnly || !snapshot.value?.selection.workflow || snapshot.loading || snapshot.failed || snapshot.exporting);
  return <div className="flex flex-col gap-2">
    <div className="flex flex-wrap items-end gap-2">
      <ChoicePicker label="Export format" value={format} options={[{ value: "xlsx", label: "Excel (.xlsx)" }, { value: "csv", label: "CSV" }]}
        onChange={value => setFormat(value === "csv" ? "csv" : "xlsx")} />
      <Button className="aria-disabled:opacity-45" aria-disabled={disabled || query.from !== query.to} onClick={() => { if (!disabled && query.from === query.to) void model.download({ scope: "day", format }); }}>Export day</Button>
      <Button className="aria-disabled:opacity-45" aria-disabled={disabled} onClick={() => { if (!disabled) void model.download({ scope: "range", format }); }}>Export range</Button>
      <Button className="aria-disabled:opacity-45" aria-disabled={disabled} onClick={() => { if (!disabled) void model.download({ scope: "workbook", format }); }}>Export workbook</Button>
    </div>
    <p className="text-caption text-ui-muted">{readOnly ?? (!query.workflow ? "Choose a workflow to export." : "Workbook includes all dates for the selected workflow and outcome.")}</p>
    {snapshot.exporting && <p role="status" className="text-body">Preparing download…</p>}
    {snapshot.exportFailed && <FailureNotice sentence="Couldn't download records. Refresh the selection and try again." action={{ label: "Refresh selection", onClick: model.retry }} />}
  </div>;
}

export function DailyRecords({ onOpenRun }: { onOpenRun?: OpenRun }) {
  const model = useDailyRecords();
  return <section aria-label="Daily records" className="hub-sheets-library settings-compact-page min-w-0">
    <PageHeading title="Records" description="Read-only workflow records by Pacific day." />
    <div className="flex flex-col gap-4">
      <RecordFilters model={model} />
      <RecordExports model={model} />
      {!model.valid && <FailureNotice sentence="Select up to 31 consecutive days in order." />}
      {model.snapshot.loading && <p role="status" className="text-body text-ui-muted">Loading records…</p>}
      {model.snapshot.failed && <FailureNotice sentence="Couldn't load records." action={{ label: "Retry", onClick: model.retry }} />}
      <RecordsGrid model={model} onOpenRun={onOpenRun} />
    </div>
  </section>;
}

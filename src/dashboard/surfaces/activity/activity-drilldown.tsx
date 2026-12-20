import { LoadingRegion, SettingsRowsSkeleton } from "../shared/loading/loading.js";
import { useReportRetryFocus } from "../shared/report-retry-focus-model.js";
import { dsStatusOf } from "../shared/status/status-model.js";
import { useEffect, useMemo, useRef, type Ref, type ReactNode } from 'react';
import { ArrowDownUp } from 'lucide-react';
import { Button, ButtonLink, FailureNotice, PageBreadcrumbs, SearchInput, Select, TBody, TD, TH, THead, TR, Table } from '../../ds/ui.js';
import { dsIcon } from '../../ds/theme/tokens.js';
import { LogPanel } from '../run-detail/log-panel.js';
import { StatusBadge } from '../shared/status/status.js';
import { activityDuration, type ActivitySummary } from './activity-view-model.js';
import { activityDrilldown, activityDrilldownTitle, activityOrderValue, setActivityOrder, ACTIVITY_RUN_ORDERS, ACTIVITY_RUN_PAGE_SIZE, type ActivityDrilldownData, type ActivityBrowse, type ActivityRunRecord, type ActivitySelectionHandler } from './activity-drilldown-model.js';

function RunStatus({ run }: { run: ActivityRunRecord }) {
  return <StatusBadge presentation="queue" status={(run.status === 'completed' ? run.readback === true ? 'verifiedDone' : 'doneWarnings' : run.status === 'waiting' ? 'waiting' : dsStatusOf(run.status))} />;
}

export function ActivityBreadcrumbs({ report, selection, onSelection, browse }: { report: ActivitySummary; selection: ActivityBrowse; onSelection: ActivitySelectionHandler; browse?: ActivityDrilldownData }) {
  const result = browse ?? (report.runs ? activityDrilldown(report.runs, selection) : undefined);
  const title = activityDrilldownTitle(selection, result?.state === 'loaded' ? result.workflowLabel : undefined);
  const breadcrumbs = [{ label: 'Analytics', onClick: () => onSelection(null) },
    { label: title, onClick: () => onSelection({ ...selection, run: undefined }) },
    ...(selection.run ? [{ label: result?.state === 'loaded' && result.run ? result.run.subject : 'Run unavailable' }] : [])];
  return <PageBreadcrumbs label="Analytics breadcrumbs" items={breadcrumbs} />;
}

type LoadedDrilldown = Extract<ActivityDrilldownData, { state: 'loaded' }>;
type RunsTableProps = Readonly<{ result: LoadedDrilldown; selection: ActivityBrowse; onSelection: ActivitySelectionHandler; title: string; locked: boolean }>;

function RunName({ run, selection, onSelection, locked }: Readonly<{ run: ActivityRunRecord; selection: ActivityBrowse; onSelection: ActivitySelectionHandler; locked: boolean }>) {
  return <ButtonLink href="#" variant="ghost" aria-label={`Open logs for ${run.subject}, ${run.displayId}`} aria-disabled={locked || undefined}
    className="!h-auto max-w-full !justify-start !p-0 text-left text-ui-info hover:underline"
    onClick={event => {
      event.preventDefault();
      if (!locked) onSelection({ ...selection, run: run.id });
    }}>
    <span className="flex min-w-0 flex-col">
      <span className="text-control">{run.subject}</span>
      <span className="text-caption tabular-nums text-ui-muted">{run.displayId}</span>
    </span>
  </ButtonLink>;
}

function RunsTable({ result, selection, onSelection, title, locked }: RunsTableProps) {
  const showWorkflow = !selection.workflow;
  const showStatus = selection.metric === 'outstanding';
  return <Table label={title} layout="fixed">
    <colgroup><col />{showWorkflow && <col className="w-[27%]" />}{showStatus && <col className="w-[20%]" />}<col className="w-[18%]" /></colgroup>
    <THead><TR>{['Name', ...(showWorkflow ? ['Workflow'] : []), ...(showStatus ? ['Status'] : []), 'Duration'].map(label => <TH key={label} align={label === 'Duration' ? 'right' : 'left'}>{label}</TH>)}</TR></THead>
    <TBody>{result.rows.map(run => <TR key={run.id}>
      <TD><RunName run={run} selection={selection} onSelection={onSelection} locked={locked} /></TD>
      {showWorkflow && <TD>{run.workflowLabel}</TD>}{showStatus && <TD><RunStatus run={run} /></TD>}<TD align="right" className="tabular-nums">{activityDuration(run.seconds)}</TD>
    </TR>)}</TBody>
  </Table>;
}

function RunsList({ result, selection, onSelection, title, locked }: RunsTableProps) {
  const searching = !!selection.query?.trim();
  const noun = result.total === 1 ? 'run' : 'runs';
  return <>
    <p className="mb-3 mt-0 text-caption text-ui-muted" role="status">{result.totalMatches}{searching ? ` of ${result.total}` : ''} {selection.metric === 'timed' ? `completed ${noun} with recorded duration` : noun}</p>
    <div role="group" aria-label="Run filters" className="mb-3 flex min-w-0 items-center gap-3">
      <SearchInput aria-label="Search runs" placeholder="Search name or run ID" className="min-w-0 flex-1" maxLength={500}
        value={selection.query ?? ''} onChange={event => onSelection({ ...selection, query: event.target.value, page: 0, run: undefined }, 'replace')}
        onClear={() => onSelection({ ...selection, query: undefined, page: 0, run: undefined })} />
      <Select aria-label="Run order" variant="toolbar" value={activityOrderValue(selection)}
        icon={<ArrowDownUp aria-hidden className={dsIcon.sm} />} onChange={event => onSelection(setActivityOrder(selection, event.target.value))}>
        {ACTIVITY_RUN_ORDERS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </Select>
    </div>
    <div className="overflow-hidden rounded-[var(--ds-radius-body-group)] border border-ui-stroke bg-ui-panel">
      <RunsTable result={result} selection={selection} onSelection={onSelection} title={title} locked={locked} />
      {!result.rows.length && <p className="m-0 px-4 py-6 text-center text-body text-ui-secondary">{searching ? 'No runs match your search.' : 'No matching runs in this period.'}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ui-stroke px-4 py-2 text-caption text-ui-muted">
        <span>{result.totalMatches ? `${result.start + 1}–${Math.min(result.totalMatches, result.start + ACTIVITY_RUN_PAGE_SIZE)} of ${result.totalMatches}` : '0 runs'}</span>
        <span className="flex gap-2">
          <Button size="sm" variant="ghost" disabled={locked || selection.page === 0}
            onClick={() => onSelection({ ...selection, page: selection.page - 1 })}>Previous</Button>
          <Button size="sm" variant="ghost" disabled={locked || result.start + ACTIVITY_RUN_PAGE_SIZE >= result.totalMatches}
            onClick={() => onSelection({ ...selection, page: selection.page + 1 })}>Next</Button>
        </span>
      </div>
    </div>
  </>;
}

function DrilldownBody({ result, missing, onRetry, retryAction, ...list }: Omit<RunsTableProps, 'result'> & Readonly<{
  result: ActivityDrilldownData; missing: boolean; onRetry?: () => void; retryAction: Ref<HTMLButtonElement>
}>) {
  if (missing) return <LoadingRegion label="Loading Analytics runs"><SettingsRowsSkeleton rows={3} presentation="result" /></LoadingRegion>;
  const action = onRetry ? { label: 'Retry', onClick: onRetry, ref: retryAction } : undefined;
  if (result.state === 'unavailable') return <FailureNotice sentence={result.reason} action={action} />;
  const { run } = result;
  if (run && (run.steps === undefined || run.timeline === undefined)) return <FailureNotice sentence="Run details are unavailable for this report." action={action} />;
  if (run?.steps !== undefined && run.timeline !== undefined) return <div className="mt-3 flex h-[calc(var(--ds-space-base)*72)] min-w-0 flex-col"><LogPanel key={run.id} title={run.subject}
    steps={run.steps} timeline={run.timeline} /></div>;
  return <RunsList result={result} {...list} />;
}

export function ActivityDrilldown({ report, selection, onSelection, browse, pending = false, blocked = false, onRetry, children }: {
  report?: ActivitySummary; selection: ActivityBrowse; onSelection: ActivitySelectionHandler; browse?: ActivityDrilldownData;
  pending?: boolean; blocked?: boolean; onRetry?: () => void; children: ReactNode;
}) {
  const runs = report?.runs;
  const result = useMemo(() => browse ?? (runs ? activityDrilldown(runs, selection) : { state: 'unavailable' as const, reason: 'Run details are unavailable for this report.' }), [browse, runs, selection]);
  const loaded = result.state === 'loaded';
  const settled = loaded && (!result.run || (result.run.steps !== undefined && result.run.timeline !== undefined));
  const missing = pending && browse === undefined;
  const { region: heading, action, run: retry, cancel } = useReportRetryFocus<HTMLHeadingElement>(
    JSON.stringify([report?.range, selection]), settled && !missing, onRetry,
  );
  const filterKey = JSON.stringify([selection.sort, selection.query]);
  const focusContext = `${selection.metric}:${selection.workflow ?? ''}:${selection.run ?? ''}`;
  const previousFocus = useRef({ filterKey, focusContext });
  useEffect(() => {
    const previous = previousFocus.current;
    previousFocus.current = { filterKey, focusContext };
    if (previous.focusContext === focusContext && previous.filterKey !== filterKey) return;
    heading.current?.focus({ preventScroll: true });
  }, [focusContext, filterKey, selection.page, heading]);
  if (report === undefined) return children;
  const title = activityDrilldownTitle(selection, result.state === 'loaded' ? result.workflowLabel : undefined);
  const openRun = result.state === 'loaded' ? result.run : undefined;
  return <section aria-label="Analytics runs" className="min-w-0">
    <h2 ref={heading} onBlur={cancel} tabIndex={-1} className={`mb-1 mt-0 w-fit rounded-sm text-section outline-none ${openRun ? 'sr-only' : ''}`}>{openRun ? `${openRun.subject} logs` : title}</h2>
    <DrilldownBody result={result} missing={missing} onRetry={onRetry && retry} retryAction={action}
      selection={selection} onSelection={onSelection} title={title} locked={pending || blocked} />
  </section>;
}

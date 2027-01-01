import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { LoadingRegion, SettingsRowsSkeleton } from "../shared/loading/loading.js";
import { dsStatusOf } from "../shared/status/status-model.js";
import { useLayoutEffect, useMemo, type MouseEventHandler, type Ref, type ReactNode } from 'react';
import { ArrowDownUp, Search } from 'lucide-react';
import { Button, ButtonLink, EmptyState, FailureNotice, PageBreadcrumbs, SearchInput, Select, TBody, TD, TH, THead, TR, Table, TableStatus, Tooltip } from '../../ds/ui.js';
import { DS_STATUS, statusExplanation } from '../../ds/primitives/status-model.js';
import { dsFocus, dsIcon, dsText } from '../../ds/theme/tokens.js';
import { LogPanel } from '../run-detail/log-panel.js';
import { analyticsPeriodLabel } from './analytics-model.js';
import { activityDuration, type ActivitySummary } from './activity-view-model.js';
import { activityDrilldown, activityDrilldownTitle, activityOrderValue, activityRunEnded, setActivityOrder, useActivityRunsRetry,
  ACTIVITY_RUN_ORDERS, ACTIVITY_RUN_PAGE_SIZE, type ActivityDrilldownData, type ActivityBrowse, type ActivityRefresh, type ActivityRunRecord, type ActivitySelectionHandler } from './activity-drilldown-model.js';

function displayedStatus({ status, readback }: ActivityRunRecord) {
  if (status === 'completed') return readback === true ? 'verifiedDone' : 'doneWarnings';
  return status === 'waiting' ? 'waiting' : dsStatusOf(status);
}

function RunStatus({ run }: { run: ActivityRunRecord }) {
  const status = displayedStatus(run);
  return <TableStatus status={status}><Tooltip content={statusExplanation(status)} variant="wrap"><span>{DS_STATUS[status].label}</span></Tooltip></TableStatus>;
}

export function ActivityBreadcrumbs({ report, selection, onSelection, browse }: {
  report: ActivitySummary; selection: ActivityBrowse; onSelection: ActivitySelectionHandler; browse?: ActivityDrilldownData | null;
}) {
  const result = browse === undefined && report.runs ? activityDrilldown(report.runs, selection) : browse;
  const title = activityDrilldownTitle(selection, result?.state === 'loaded' ? result.workflowLabel : undefined);
  const runLabel = result?.state === 'loaded' && result.run ? result.run.subject : result === null ? 'Logs' : 'Run unavailable';
  const breadcrumbs = [{ label: 'Analytics', onClick: () => onSelection(null) },
    { id: JSON.stringify([selection.metric, selection.workflow]), label: title, onClick: () => onSelection({ ...selection, run: undefined }) },
    ...(selection.run ? [{ label: runLabel }] : [])];
  return <>
    <PageBreadcrumbs label="Analytics breadcrumbs" className="settings-pane-path" items={breadcrumbs} />
    <span data-analytics-period className="text-control tabular-nums text-ui-secondary">{analyticsPeriodLabel(report.range)}</span>
  </>;
}

type LoadedDrilldown = Extract<ActivityDrilldownData, { state: 'loaded' }>;
type RunsTableProps = Readonly<{ result: LoadedDrilldown; selection: ActivityBrowse; onSelection: ActivitySelectionHandler; title: string; locked: boolean }>;

function RunName({ run, selection, onSelection, locked }: Readonly<{ run: ActivityRunRecord; selection: ActivityBrowse; onSelection: ActivitySelectionHandler; locked: boolean }>) {
  return <ButtonLink href="#" variant="ghost" aria-label={`Open run for ${run.subject}, ${run.displayId}`} aria-disabled={locked || undefined}
    className="!h-auto max-w-full !justify-start !p-0 text-left text-ui-primary hover:underline"
    onClick={event => {
      event.preventDefault();
      if (!locked) onSelection({ ...selection, run: run.id });
    }}>
    <span className="flex min-w-0 flex-col">
      <span className="text-control font-medium">{run.subject}</span>
      <span className="text-body font-normal tabular-nums text-ui-muted">{run.displayId}</span>
    </span>
  </ButtonLink>;
}

function RunsTable({ result, selection, onSelection, title, locked }: RunsTableProps) {
  const showWorkflow = !selection.workflow;
  const showStatus = selection.metric === 'outstanding';
  return <Table label={title} on="page" layout="fixed">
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
  const page = (offset: number) => { if (!locked) onSelection({ ...selection, page: selection.page + offset }); };
  return <>
    <p className="mb-3 mt-0 text-caption text-ui-muted" role="status">{result.totalMatches}{searching ? ` of ${result.total}` : ''} {selection.metric === 'timed' ? `done ${noun} with recorded duration` : noun}</p>
    <div role="group" aria-label="Run filters" className="mb-3 flex min-w-0 items-center gap-3">
      <SearchInput aria-label="Search runs" autoComplete="off" spellCheck={false} placeholder="Search name or run ID" className="min-w-0 flex-1" maxLength={500}
        value={selection.query ?? ''} onChange={event => onSelection({ ...selection, query: event.target.value, page: 0, run: undefined }, 'replace')}
        onClear={() => onSelection({ ...selection, query: undefined, page: 0, run: undefined })} />
      <Select aria-label="Run order" variant="toolbar" value={activityOrderValue(selection)}
        icon={<ArrowDownUp aria-hidden className={dsIcon.sm} />} onChange={event => onSelection(setActivityOrder(selection, event.target.value))}>
        {ACTIVITY_RUN_ORDERS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </Select>
    </div>
    {!result.rows.length ? <EmptyState className="min-h-[60vh]" icon={<Search aria-hidden />}
      title={searching ? 'No runs match your search' : 'No matching runs in this period'} /> : <div>
      <RunsTable result={result} selection={selection} onSelection={onSelection} title={title} locked={locked} />
      <div className="flex flex-wrap items-center justify-between gap-2 py-2 text-body text-ui-muted">
        <span>{`${result.start + 1}–${Math.min(result.totalMatches, result.start + ACTIVITY_RUN_PAGE_SIZE)} of ${result.totalMatches}`}</span>
        <span className="flex gap-2">
          <Button size="sm" variant="ghost" aria-disabled={locked || undefined} disabled={selection.page === 0} onClick={() => page(-1)}>Previous</Button>
          <Button size="sm" variant="ghost" aria-disabled={locked || undefined} disabled={result.start + ACTIVITY_RUN_PAGE_SIZE >= result.totalMatches} onClick={() => page(1)}>Next</Button>
        </span>
      </div>
    </div>}
  </>;
}

function DrilldownBody({ result, onRetry, retryAction, logs, locked, ...list }: Omit<RunsTableProps, 'result'> & Readonly<{
  result: ActivityDrilldownData; onRetry?: MouseEventHandler<HTMLButtonElement>; retryAction: Ref<HTMLButtonElement>; logs: Ref<HTMLElement>
}>) {
  const header = useMemo(() => ({ exportsBlocked: locked }), [locked]);
  const openRun = result.state === 'loaded' ? result.run : undefined;
  const ended = openRun !== undefined && activityRunEnded(openRun);
  const summary = openRun?.summary;
  const body = useMemo(() => ({ summary: summary ?? { facts: [], ended } }), [summary, ended]);
  const action = onRetry ? { label: 'Retry', onClick: onRetry, ref: retryAction } : undefined;
  if (result.state === 'unavailable') return result.outsideResult
    ? <FailureNotice empty className="min-h-[calc(100vh-14rem)]" sentence="This list is gone" action={{ label: 'Back to Analytics', onClick: () => list.onSelection(null) }} />
    : <FailureNotice empty className="min-h-[calc(100vh-14rem)]" sentence={result.reason === ERROR_CATALOG.DASHBOARD_READ_FAILED.text
      ? 'Could not load Analytics' : result.reason.replace(/\.$/u, '')} action={action} />;
  const { run } = result;
  if (run && (run.steps === undefined || run.timeline === undefined)) return <FailureNotice empty className="min-h-[calc(100vh-14rem)]"
    sentence="Run details are unavailable for this report" action={action} />;
  if (run?.steps !== undefined && run.timeline !== undefined) {
    return <div className="mt-3 flex h-[calc(var(--ds-space-base)*72)] min-w-0 flex-col">
      <LogPanel
        key={run.id}
        title={run.subject}
        steps={run.steps}
        timeline={run.timeline}
        regionRef={logs}
        header={header}
        body={body}
      />
    </div>;
  }
  return <RunsList result={result} locked={locked} {...list} />;
}

function renderRefreshRefusal(reason: string | undefined, onRetry: MouseEventHandler<HTMLButtonElement> | undefined, retryAction: Ref<HTMLButtonElement>) {
  return reason && <FailureNotice empty className="min-h-[calc(100vh-14rem)]" sentence="Could not load Analytics" detail={reason}
    {...(onRetry === undefined ? {} : { action: { label: "Retry", onClick: onRetry, ref: retryAction } })} />;
}

export function ActivityDrilldown({ report, selection, onSelection, browse, pending = false, blocked = false, refresh, onRetry, children }: {
  report?: ActivitySummary; selection: ActivityBrowse; onSelection: ActivitySelectionHandler; browse?: ActivityDrilldownData | null;
  pending?: boolean; blocked?: boolean; refresh?: ActivityRefresh; onRetry?: () => void; children: ReactNode;
}) {
  const { result, heading, logs, attachBody, attachRetry, retry, cancel, settleFocus, loading, showLogs, keepBody, refreshReason } = useActivityRunsRetry({
    report, selection, browse, pending, refresh, onRetry,
  });
  useLayoutEffect(settleFocus);
  if (report === undefined) return children;
  const { workflowLabel, run: openRun } = result?.state === 'loaded' ? result : {};
  const title = activityDrilldownTitle(selection, workflowLabel);
  const retryHandler = onRetry && retry;
  return <section aria-label="Analytics runs" className="min-w-0">
    <h2 ref={heading} onBlur={cancel} tabIndex={-1} className={`mb-1 mt-0 w-fit rounded-sm ${dsText.pageTitle} ${showLogs ? 'sr-only' : dsFocus}`}>{showLogs && openRun ? `${openRun.subject} logs` : title}</h2>
    {renderRefreshRefusal(refreshReason, retryHandler, attachRetry)}
    {loading && <LoadingRegion label="Loading Analytics runs"><SettingsRowsSkeleton rows={3} presentation="result" /></LoadingRegion>}
    {keepBody && result && <div ref={attachBody}><DrilldownBody result={result} onRetry={retryHandler} retryAction={attachRetry} logs={logs}
      selection={selection} onSelection={onSelection} title={title} locked={pending || blocked} /></div>}
  </section>;
}

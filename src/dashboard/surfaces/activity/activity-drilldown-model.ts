import { useCallback, useMemo, useRef, useState, type MouseEvent } from 'react';
import { isTerminalQueueStatus } from "../../../models/dashboard/projection.js";
import { ERROR_CATALOG } from '../../../models/failures/error-catalog.js';
import { useDisplacedFocus, useReportRetryFocus, useRetryLoading } from '../shared/report-retry-focus-model.js';
import type { QueueStatus } from "../shared/status/status-model.js";
import type { RunSummary } from '../run-detail/data/run-data-model.js';
import type { LogStep } from '../run-detail/logs/log-feed-model.js';
import type { LogTimelineStage } from '../run-detail/logs/log-timeline-model.js';
import type { ActivitySummary } from './activity-view-model.js';

export type ActivityRunRecord = Readonly<{
  id: string; displayId: string; subject: string; day: string; workflowId: string; workflowLabel: string;
  status: 'completed' | 'waiting' | QueueStatus; seconds: number | null; attempt: number;
  readback: boolean | null;
  steps?: readonly LogStep[]; timeline?: readonly LogTimelineStage[];
  summary?: RunSummary;
}>;

export function activityRunEnded({ status }: ActivityRunRecord): boolean {
  return status === 'completed' || status !== 'waiting' && isTerminalQueueStatus(status);
}

export type ActivityDrilldownData =
  | Readonly<{ state: "unavailable"; reason: string; outsideResult?: true }>
  | Readonly<{ state: "loaded"; total: number; totalMatches: number; rows: readonly ActivityRunRecord[];
      run?: ActivityRunRecord; start: number; workflowLabel?: string }>;

function useRunsRecoveryFocus({ scope, owner, ready, showLogs, onRetry }: {
  scope: string; owner?: object; ready: boolean; showLogs: boolean; onRetry: () => void;
}) {
  const activated = useRef<HTMLButtonElement | null>(null);
  const logs = useRef<HTMLElement>(null);
  const focus = useReportRetryFocus<HTMLHeadingElement>(scope, ready, onRetry, { owner });
  const { action, region: heading } = focus;
  const attachRetry = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return;
    const detach = action(node);
    return () => {
      detach?.();
      if (activated.current === node) activated.current = null;
    };
  }, [action]);
  const settleFocus = () => {
    const target = showLogs ? logs.current : heading.current;
    focus.settle(target);
    if (ready && showLogs && document.activeElement === heading.current) target?.focus({ preventScroll: true });
  };
  const retry = (event: MouseEvent<HTMLButtonElement>) => {
    if (activated.current === event.currentTarget) return;
    activated.current = event.currentTarget;
    focus.run(event);
  };
  return { heading, logs, attachRetry, retry, cancel: focus.cancel, settleFocus };
}

export type ActivityRefresh = Readonly<{ owner?: object; reading?: boolean; reason?: string }>;
type RefreshRefusal = { scope: string; owner?: object; reason: string };

function activityDrilldownReadState(result: ActivityDrilldownData | null | undefined) {
  if (!result || result.state === 'unavailable') return { ready: false, showLogs: false };
  const run = result.run;
  const showLogs = run?.steps !== undefined && run.timeline !== undefined;
  return { ready: !run || showLogs, showLogs };
}

function useRefreshRefusal(scope: string, refresh: ActivityRefresh | undefined, waiting: boolean) {
  const { owner, reason } = refresh ?? {};
  const [refusal, setRefusal] = useState<RefreshRefusal>();
  const retained = refusal?.scope === scope && refusal.owner === owner ? refusal : undefined;
  const current = reason || (waiting ? retained?.reason : undefined);
  if (current !== retained?.reason || retained !== refusal) setRefusal(current ? { scope, owner, reason: current } : undefined);
  return current;
}

function runsReadState({ retrying, reading, first, ready, refusal }: {
  retrying: boolean; reading: boolean; first: boolean; ready: boolean; refusal: string | undefined;
}) {
  const reason = ready || first ? refusal : undefined;
  const loading = retrying || (first ? !reason : reading);
  return { loading, refreshReason: loading || !reason ? undefined : reason };
}

export function useActivityRunsRetry({ report, selection, browse, pending, refresh, onRetry }: {
  report?: ActivitySummary; selection: ActivityBrowse; browse?: ActivityDrilldownData | null; pending: boolean; refresh?: ActivityRefresh; onRetry?: () => void;
}) {
  const { range, runs } = report ?? {};
  const result = useMemo(() => browse === undefined
    ? (runs ? activityDrilldown(runs, selection) : { state: 'unavailable' as const, reason: 'Run details are unavailable for this report.' })
    : browse, [browse, runs, selection]);
  const scope = JSON.stringify([range, selection]);
  const { owner, reading } = refresh ?? {};
  const waiting = pending || reading === true;
  const refusal = useRefreshRefusal(scope, refresh, waiting);
  const { retrying, start } = useRetryLoading({ scope, owner, result, waiting });
  const { ready, showLogs } = activityDrilldownReadState(result);
  const { loading, refreshReason } = runsReadState({ retrying, reading: pending && browse === undefined, first: result === null, ready, refusal });
  const refused = refreshReason !== undefined;
  const body = useDisplacedFocus();
  const { heading, logs, attachRetry, retry, cancel, settleFocus: settleRecoveryFocus } = useRunsRecoveryFocus({
    scope, owner, ready: ready && !loading && !refused, showLogs, onRetry: () => {
      start();
      if (!waiting) onRetry?.();
    },
  });
  const visibleLogs = showLogs && !loading && !refused;
  const filterKey = JSON.stringify([selection.sort, selection.query]);
  const focusContext = JSON.stringify([selection.metric, selection.workflow, selection.run]);
  const previousFocus = useRef<{ filterKey: string; focusContext: string; page: number }>(undefined);
  const settleFocus = () => {
    settleRecoveryFocus();
    body.recover(heading.current, refused);
    const previous = previousFocus.current;
    previousFocus.current = { filterKey, focusContext, page: selection.page };
    if (previous?.focusContext === focusContext && (previous.filterKey !== filterKey || previous.page === selection.page)) return;
    (visibleLogs ? logs.current : heading.current)?.focus({ preventScroll: true });
  };
  return { heading, logs, attachRetry, retry, cancel, settleFocus, result, loading, attachBody: body.attach, showLogs: visibleLogs,
    keepBody: !loading && !refused, refreshReason };
}

export type ActivitySort = Readonly<{ column: 'name' | 'duration'; direction: 'ascending' | 'descending' }>;
export type ActivityBrowse = Readonly<{ metric: 'completed' | 'outstanding' | 'failed' | 'timed'; workflow?: string; page: number; run?: string; sort?: ActivitySort; query?: string }>;
export type ActivitySelectionHandler = (next: ActivityBrowse | null, mode?: 'push' | 'replace') => void;
export const ACTIVITY_RUN_PAGE_SIZE = 20;
const ACTIVITY_RUN_LABELS = { completed: 'Done runs', outstanding: 'Outstanding runs', failed: 'Failed runs', timed: 'Runs with a recorded duration' } as const;

export function activityDrilldownTitle(selection: ActivityBrowse, workflowLabel?: string): string {
  if (!workflowLabel) return ACTIVITY_RUN_LABELS[selection.metric];
  return selection.metric === 'timed' ? `${workflowLabel} run times` : `${workflowLabel} · ${ACTIVITY_RUN_LABELS[selection.metric].toLowerCase()}`;
}

export const ACTIVITY_RUN_ORDERS: readonly { value: string; label: string; sort?: ActivitySort }[] = [
  { value: 'default', label: 'Default order' },
  { value: 'name-ascending', label: 'Name: A–Z', sort: { column: 'name', direction: 'ascending' } },
  { value: 'name-descending', label: 'Name: Z–A', sort: { column: 'name', direction: 'descending' } },
  { value: 'duration-descending', label: 'Duration: longest first', sort: { column: 'duration', direction: 'descending' } },
  { value: 'duration-ascending', label: 'Duration: shortest first', sort: { column: 'duration', direction: 'ascending' } },
];

export function activityOrderValue(selection: ActivityBrowse): string {
  return selection.sort ? `${selection.sort.column}-${selection.sort.direction}` : 'default';
}

export function setActivityOrder(selection: ActivityBrowse, value: string): ActivityBrowse {
  const option = ACTIVITY_RUN_ORDERS.find(option => option.value === value);
  if (!option) throw new Error('ACTIVITY_ORDER_INVALID');
  return { ...selection, page: 0, run: undefined, sort: option.sort };
}

const nameOrder = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

function compareRuns(a: ActivityRunRecord, b: ActivityRunRecord, sort: ActivitySort): number {
  if (sort.column === 'duration') {
    if (a.seconds === null && b.seconds !== null) return 1;
    if (b.seconds === null && a.seconds !== null) return -1;
  }
  const order = sort.column === 'name' ? nameOrder.compare(a.subject, b.subject)
    : a.seconds === null || b.seconds === null ? 0 : a.seconds - b.seconds;
  return (sort.direction === 'ascending' ? order : -order) || nameOrder.compare(a.id, b.id);
}

function assertUniqueRunIds(records: readonly ActivityRunRecord[]): void {
  const ids = new Set<string>();
  for (const row of records) {
    if (!row.id || ids.has(row.id)) throw new Error('ACTIVITY_RUN_ID_INVALID');
    ids.add(row.id);
  }
}

export function activityDrilldown(records: readonly ActivityRunRecord[], selection: ActivityBrowse) {
  assertUniqueRunIds(records);
  if (selection.workflow && !records.some(row => row.workflowId === selection.workflow)) return { state: 'unavailable' as const, reason: 'This workflow has no runs in the selected period.' };
  const population = records.filter(row => (!selection.workflow || row.workflowId === selection.workflow) &&
    (selection.metric === 'outstanding' ? row.status === 'running' || row.status === 'waiting' : selection.metric === 'timed' ? row.status === 'completed' && row.seconds !== null : row.status === selection.metric));
  const terms = selection.query?.trim().toLocaleLowerCase('en').split(/\s+/).filter(Boolean) ?? [];
  const matches = population.filter(row => {
    const text = `${row.subject} ${row.displayId} ${row.id}`.toLocaleLowerCase('en');
    return terms.every(term => text.includes(term));
  });
  const sort = selection.sort;
  if (sort) matches.sort((a, b) => compareRuns(a, b, sort));
  if (!Number.isInteger(selection.page) || selection.page < 0 || selection.page > Math.max(0, Math.ceil(matches.length / ACTIVITY_RUN_PAGE_SIZE) - 1)) {
    return { state: 'unavailable' as const, outsideResult: true as const, reason: ERROR_CATALOG.ACTIVITY_POPULATION_PAGE_UNAVAILABLE.text };
  }
  const run = selection.run ? matches.find(row => row.id === selection.run) : undefined;
  if (selection.run && !run) return { state: 'unavailable' as const, reason: 'This run is not part of the selected Analytics result.' };
  const start = selection.page * ACTIVITY_RUN_PAGE_SIZE;
  return { state: 'loaded' as const, matches, totalMatches: matches.length, total: population.length, rows: matches.slice(start, start + ACTIVITY_RUN_PAGE_SIZE), run, start,
    workflowLabel: selection.workflow ? records.find(row => row.workflowId === selection.workflow)!.workflowLabel : undefined };
}

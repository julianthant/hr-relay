import { useCallback, useRef, useState, type MouseEvent } from 'react';
import { useReportRetryFocus } from '../shared/report-retry-focus-model.js';
import type { QueueStatus } from "../shared/status/status-model.js";
import type { LogStep } from '../run-detail/logs/log-feed-model.js';
import type { LogTimelineStage } from '../run-detail/logs/log-timeline-model.js';

export type ActivityRunRecord = Readonly<{
  id: string; displayId: string; subject: string; day: string; workflowId: string; workflowLabel: string;
  status: 'completed' | 'waiting' | QueueStatus; seconds: number | null; attempt: number;
  readback: boolean | null;
  steps?: readonly LogStep[]; timeline?: readonly LogTimelineStage[];
}>;

export type ActivityDrilldownData =
  | Readonly<{ state: "unavailable"; reason: string }>
  | Readonly<{ state: "loaded"; total: number; totalMatches: number; rows: readonly ActivityRunRecord[];
      run?: ActivityRunRecord; start: number; workflowLabel?: string }>;

function useRunsRecoveryFocus(scope: string, ready: boolean, showLogs: boolean, onRetry: () => void) {
  const activated = useRef<HTMLButtonElement | null>(null);
  const removed = useRef<string | undefined>(undefined);
  const logs = useRef<HTMLElement>(null);
  const focus = useReportRetryFocus<HTMLHeadingElement>(scope, ready, onRetry);
  const { action, region: heading } = focus;
  const attachRetry = useCallback((node: HTMLButtonElement | null) => {
    if (!node) return;
    action(node);
    return () => {
      if (document.activeElement === node) removed.current = scope;
      if (activated.current === node) activated.current = null;
    };
  }, [scope, action]);
  const settleFocus = () => {
    const active = document.activeElement;
    const target = showLogs ? logs.current : heading.current;
    const lostRetry = removed.current === scope && active === document.body;
    removed.current = undefined;
    if (ready && (lostRetry || showLogs && active === heading.current)) target?.focus({ preventScroll: true });
  };
  const retry = (event: MouseEvent<HTMLButtonElement>) => {
    if (activated.current === event.currentTarget) return;
    activated.current = event.currentTarget;
    focus.run(event);
  };
  return { heading, logs, attachRetry, retry, cancel: focus.cancel, settleFocus };
}

type RunsRetry = { scope: string; result: ActivityDrilldownData; waiting: boolean };

function activityDrilldownReadState(result: ActivityDrilldownData, missing: boolean) {
  if (missing || result.state === 'unavailable') return { ready: false, showLogs: false };
  const run = result.run;
  const showLogs = run?.steps !== undefined && run.timeline !== undefined;
  return { ready: !run || showLogs, showLogs };
}

export function useActivityRunsRetry({ scope, result, hasBrowse, pending, onRetry }: {
  scope: string; result: ActivityDrilldownData; hasBrowse: boolean; pending: boolean; onRetry?: () => void;
}) {
  const [started, setStarted] = useState<RunsRetry>();
  const retrying = started?.scope === scope && (pending || !started.waiting && started.result === result);
  if (started && !retrying) setStarted(undefined);
  else if (started && pending && !started.waiting) setStarted({ ...started, waiting: true });
  const missing = retrying || pending && !hasBrowse;
  const { ready, showLogs } = activityDrilldownReadState(result, missing);
  const focus = useRunsRecoveryFocus(scope, ready, showLogs, () => {
    setStarted({ scope, result, waiting: pending });
    if (!pending) onRetry?.();
  });
  return { ...focus, missing, showLogs };
}

export type ActivitySort = Readonly<{ column: 'name' | 'duration'; direction: 'ascending' | 'descending' }>;
export type ActivityBrowse = Readonly<{ metric: 'completed' | 'outstanding' | 'failed' | 'timed'; workflow?: string; page: number; run?: string; sort?: ActivitySort; query?: string }>;
export type ActivitySelectionHandler = (next: ActivityBrowse | null, mode?: 'push' | 'replace') => void;
export const ACTIVITY_RUN_PAGE_SIZE = 20;
const ACTIVITY_RUN_LABELS = { completed: 'Completed runs', outstanding: 'Outstanding runs', failed: 'Failed runs', timed: 'Timed completed runs' } as const;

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
  if (!Number.isInteger(selection.page) || selection.page < 0 || selection.page > Math.max(0, Math.ceil(matches.length / ACTIVITY_RUN_PAGE_SIZE) - 1)) return { state: 'unavailable' as const, reason: 'This page is unavailable. Return to Analytics and choose a total.' };
  const run = selection.run ? matches.find(row => row.id === selection.run) : undefined;
  if (selection.run && !run) return { state: 'unavailable' as const, reason: 'This run is not part of the selected Analytics result.' };
  const start = selection.page * ACTIVITY_RUN_PAGE_SIZE;
  return { state: 'loaded' as const, matches, totalMatches: matches.length, total: population.length, rows: matches.slice(start, start + ACTIVITY_RUN_PAGE_SIZE), run, start,
    workflowLabel: selection.workflow ? records.find(row => row.workflowId === selection.workflow)!.workflowLabel : undefined };
}

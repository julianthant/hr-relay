import type { StatusBucket } from '../shell/shell-model.js';
import { UNAVAILABLE_WORKFLOW_ID } from '../../../models/dashboard/projection.js';
import { isQueueMember, isQueueTopLevel } from '../../../models/dashboard/queue-parent.js';
import { DISPLAY_STATUS_LABELS } from '../../../models/dashboard/status-vocabulary.js';
import { NEEDS_YOU_STATUSES, PROPOSED_STATUS, dsStatusOf } from '../shared/status/status-model.js';
import { BAND_LABEL } from './queue-bands-model.js';
import type { QueueGrouping } from './queue-grouping-model.js';
import { partition } from './queue-items-model.js';
import { queueItemLayout, type QueueBatch } from './queue-batches-model.js';
import { memberNeed, openPersonStatuses } from './queue-members-fold-model.js';
import type { StartFailure } from './queue-lines-model.js';
import type { QueueSurfaceWire } from './queue-model.js';

export const QUEUE_STATUS_FILTER_GROUPS: readonly { label?: string; statuses: readonly StatusBucket[] }[] = [
  { statuses: ['all', 'needsYou'] },
  { label: BAND_LABEL.attention, statuses: ['awaiting-approval', 'blocked'] },
  { label: BAND_LABEL.active, statuses: ['running', 'cancelling'] },
  { label: BAND_LABEL.queued, statuses: ['queued'] },
  { label: BAND_LABEL.failed, statuses: ['failed', 'interrupted'] },
  { label: BAND_LABEL.finished, statuses: ['done', 'partial'] },
  { label: BAND_LABEL.cancelled, statuses: ['cancelled'] },
];

export function queueStatusFilterLabel(status: StatusBucket): string {
  if (status === 'all') return 'All';
  if (status === 'needsYou') return 'Needs you or failed';
  if (status === 'awaiting-approval') return 'Waiting on you';
  if (status === 'interrupted') return DISPLAY_STATUS_LABELS.interrupted;
  return PROPOSED_STATUS[dsStatusOf(status)].accessibleLabel;
}

export function toggleQueueFilter(active: readonly StatusBucket[], value: StatusBucket): readonly StatusBucket[] {
  if (value === 'all') return ['all'];
  const specific = active.filter(entry => entry !== 'all');
  const next = specific.includes(value) ? specific.filter(entry => entry !== value) : [...specific, value];
  return next.length ? next : ['all'];
}

const RARE_STATUSES: readonly StatusBucket[] = ['cancelling', 'blocked', 'partial'];

export function shownStatuses(statuses: readonly StatusBucket[], active: readonly StatusBucket[], count: (status: StatusBucket) => number): readonly StatusBucket[] {
  return statuses.filter(status => !RARE_STATUSES.includes(status) || active.includes(status) || count(status) > 0);
}

type QueueOptions = { day: string; today: string; sort: string; order?: string; group?: QueueGrouping; active: readonly StatusBucket[] };

export function nonDefaultOptionCount({ day, today, sort, order = 'newest', group = 'status', active }: QueueOptions): number {
  const filtered = active.length > 0 && !active.includes('all');
  return Number(day !== today) + Number(filtered) + Number(sort !== 'attention' || order !== 'newest') + Number(group !== 'status');
}

export function statusFilterValue(active: readonly StatusBucket[], label: (status: StatusBucket) => string): string {
  if (active.length === 0 || active.includes('all')) return 'All';
  return active.length === 1 ? label(active[0]) : `${String(active.length)} selected`;
}

type Card = { waiting: boolean; status: QueueSurfaceWire['status']; filters: Set<StatusBucket> };

function cardStatus(row: QueueSurfaceWire | QueueBatch, members: ReturnType<typeof partition>['membersOf']): QueueSurfaceWire['status'] {
  const need = 'kind' in row ? undefined : memberNeed(row, members.get(row.runId) ?? [], members);
  if (need && row.status !== 'blocked') {
    if (need.status === 'waiting') return 'awaiting-approval';
    if (need.status === 'parked') return 'blocked';
    return need.status;
  }
  return row.pauseControl?.state === 'paused' && (row.status === 'running' || row.status === 'cancelling') ? 'queued' : row.status;
}

function cardFilters(status: Card['status'], rows: readonly QueueSurfaceWire[], members?: ReturnType<typeof partition>['membersOf']): Card {
  const filters = new Set<StatusBucket>(['all', status]);
  let waiting = status === 'blocked' || status === 'awaiting-approval';
  for (const row of rows) {
    if (row.needsSaveAnswer) waiting = true;
    if (!isQueueTopLevel(row) && !isQueueMember(row)) continue;
    filters.add(row.status);
    for (const state of openPersonStatuses(row, members?.get(row.runId) ?? [])) filters.add(state);
    if (row.surfaceKind === 'operation' && row.memberRollup.failed > 0) filters.add('failed');
  }
  if (waiting || NEEDS_YOU_STATUSES.some(state => filters.has(state))) filters.add('needsYou');
  return { status, filters, waiting };
}

export function queueCards(rows: readonly QueueSurfaceWire[]) {
  const { top, membersOf } = partition(rows);
  const { displayTop, itemByRunId } = queueItemLayout(top);
  const children = Map.groupBy(rows.filter(row => !isQueueTopLevel(row)), row => row.parent?.runId);
  const byRun = new Map<string, Card>();
  const running = new Map<string, number>();
  for (const card of displayTop) {
    const source = 'kind' in card ? card.representative : card;
    const family = 'kind' in card ? [...card.members, ...card.history] : [...itemByRunId.get(card.runId)!.attempts];
    for (const row of family) {
      for (const child of children.get(row.runId) ?? []) family.push(child);
    }
    const status = cardStatus(card, membersOf);
    const match = cardFilters(status, family, membersOf);
    for (const row of family) byRun.set(row.runId, match);
    const id = source.workflowUnavailable ? UNAVAILABLE_WORKFLOW_ID : source.workflowId;
    if (status === 'running') running.set(id, (running.get(id) ?? 0) + 1);
  }
  return { byRun, running };
}

export function filterQueueSurfaces(rows: readonly QueueSurfaceWire[], active: readonly StatusBucket[], cards = queueCards(rows), starts?: readonly StartFailure[]) {
  const counts = new Map<StatusBucket, number>();
  function matches(filters: Set<StatusBucket>, count: number) {
    for (const status of filters) counts.set(status, (counts.get(status) ?? 0) + count);
    return !active.length || active.some(status => filters.has(status));
  }
  const failedStarts = starts?.length && matches(cardFilters('failed', []).filters, starts.length) ? starts : undefined;
  const shown = new Map<Card, boolean>();
  let hidden = 0;
  const surfaces = rows.filter(row => {
    const card = cards.byRun.get(row.runId);
    if (!card) throw new Error("queue row has no card");
    const known = shown.get(card);
    if (known !== undefined) return known;
    const visible = matches(card.filters, 1);
    if (!visible && card.waiting) hidden++;
    shown.set(card, visible);
    return visible;
  });
  return { counts, hidden, surfaces, failedStarts };
}

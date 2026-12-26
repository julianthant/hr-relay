import type { StatusBucket, WorkflowCountWire } from '../shell/shell-model.js';
import { isQueueMember } from '../../../models/dashboard/queue-parent.js';
import { DISPLAY_STATUS_LABELS } from '../../../models/dashboard/status-vocabulary.js';
import { NEEDS_YOU_STATUSES, PROPOSED_STATUS, dsStatusOf } from '../shared/status/status-model.js';
import { BAND_LABEL } from './queue-bands-model.js';
import type { QueueGrouping } from './queue-grouping-model.js';
import { lookupBatchId, partition, queueItemKey } from './queue-items-model.js';
import { queueItemLayout, type QueueBatch } from './queue-batches-model.js';
import { memberNeed, openPersonStatuses } from './queue-members-fold-model.js';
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

type QueueStatusFilter = QueueSurfaceWire['status'] | 'needsYou' | 'all';

function cardStatus(row: QueueSurfaceWire | QueueBatch, members: ReturnType<typeof partition>['membersOf']): QueueSurfaceWire['status'] {
  const need = 'kind' in row ? undefined : memberNeed(row, members.get(row.runId) ?? [], members);
  if (need && row.status !== 'blocked') {
    if (need.status === 'waiting') return 'awaiting-approval';
    if (need.status === 'parked') return 'blocked';
    return need.status;
  }
  return row.pauseControl?.state === 'paused' && (row.status === 'running' || row.status === 'cancelling') ? 'queued' : row.status;
}

export function queueCardCounts(rows: readonly QueueSurfaceWire[], workflow: string): WorkflowCountWire[] {
  const { top, membersOf } = partition(rows);
  const counts = new Map<string, WorkflowCountWire>();
  for (const card of queueItemLayout(top).displayTop) {
    const source = 'kind' in card ? card.representative : card;
    const id = source.workflowUnavailable ? workflow : source.workflowId;
    const entry: WorkflowCountWire = counts.get(id) ?? { workflowId: id, count: 0, statusCounts: [] };
    const status = cardStatus(card, membersOf);
    const bucket = entry.statusCounts.find(item => item.status === status);
    if (bucket) bucket.count++;
    else entry.statusCounts.push({ status, count: 1 });
    entry.count++;
    counts.set(id, entry);
  }
  return [...counts.values()];
}

function includeFamily(rows: readonly QueueSurfaceWire[], included: Set<string>) {
  const runs = new Map(rows.map(row => [row.runId, row]));
  let size: number;
  do {
    size = included.size;
    for (const row of rows) {
      const parent = row.parent && runs.get(row.parent.runId);
      if (!parent) continue;
      const key = queueItemKey(row), owner = queueItemKey(parent);
      if (isQueueMember(row) && included.has(key)) included.add(owner);
      if (parent.surfaceKind === 'operation' && included.has(owner)) included.add(key);
    }
  } while (included.size !== size);
}

export function filterQueueSurfaces(
  surfaces: readonly QueueSurfaceWire[],
  filter: QueueStatusFilter | readonly QueueStatusFilter[],
): readonly QueueSurfaceWire[] {
  const filters = typeof filter === 'string' ? [filter] : filter;
  if (filters.length === 0 || filters.includes('all')) return surfaces;
  const wanted = (status: QueueSurfaceWire['status']): boolean => filters.some(value => value === 'needsYou'
    ? NEEDS_YOU_STATUSES.includes(status)
    : status === value);
  const matches = (surface: QueueSurfaceWire): boolean => wanted(surface.status) || openPersonStatuses(surface).some(wanted);
  const { membersOf } = partition(surfaces);
  const includedItems = new Set(surfaces.filter(row => matches(row) || wanted(cardStatus(row, membersOf))).map(queueItemKey));
  const batches = new Set(surfaces.filter(surface => includedItems.has(queueItemKey(surface)))
    .map(lookupBatchId).filter(id => id !== undefined));
  for (const surface of surfaces) {
    const batchId = lookupBatchId(surface);
    if (batchId !== undefined && batches.has(batchId)) includedItems.add(queueItemKey(surface));
  }
  includeFamily(surfaces, includedItems);
  return surfaces.filter(surface => includedItems.has(queueItemKey(surface)));
}

import type { StatusBucket } from '../shell/shell-model.js';
import { isQueueMember, isQueueTopLevel } from '../../../models/dashboard/queue-parent.js';
import { DISPLAY_STATUS_LABELS } from '../../../models/dashboard/status-vocabulary.js';
import { NEEDS_YOU_STATUSES, PROPOSED_STATUS, dsStatusOf } from '../shared/status/status-model.js';
import { BAND_LABEL } from './queue-bands-model.js';
import type { QueueGrouping } from './queue-grouping-model.js';
import { groupQueueAttempts, lookupBatchId, queueItemKey } from './queue-items-model.js';
import { openPersonStatuses } from './queue-members-fold-model.js';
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

export function queueCardCounts(rows: readonly QueueSurfaceWire[], workflow: string): ReadonlyMap<StatusBucket, number> {
  const cards = new Map<string, Set<StatusBucket>>();
  const runs = new Map(rows.map(row => [row.runId, row]));
  for (const row of rows) {
    let root = row;
    const seen = new Set<string>();
    while (isQueueMember(root) && root.parent !== null) {
      if (seen.has(root.runId)) throw new Error('queue-parent-cycle');
      seen.add(root.runId);
      const parent = runs.get(root.parent.runId);
      if (!parent) break;
      root = parent;
    }
    if (!isQueueTopLevel(root) || root.workflowId !== workflow && !root.workflowUnavailable) continue;
    const key = lookupBatchId(root) ?? queueItemKey(root);
    const statuses = cards.get(key) ?? new Set<StatusBucket>(['all']);
    cards.set(key, statuses);
    for (const status of [row.status, ...openPersonStatuses(row)]) {
      statuses.add(status);
      if (NEEDS_YOU_STATUSES.includes(status)) statuses.add('needsYou');
    }
  }
  const counts = new Map<StatusBucket, number>();
  for (const statuses of cards.values()) {
    for (const status of statuses) counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  return counts;
}

function addChildren(surfaces: readonly QueueSurfaceWire[], includedItems: Set<string>): boolean {
  let changed = false;
  const includedParents = new Set(surfaces
    .filter(surface => includedItems.has(queueItemKey(surface)) && surface.surfaceKind === 'operation')
    .map(surface => String(surface.runId)));
  for (const surface of surfaces) {
    if (surface.parent === null || !includedParents.has(String(surface.parent.runId))) continue;
    const key = queueItemKey(surface);
    if (includedItems.has(key)) continue;
    includedItems.add(key);
    changed = true;
  }
  return changed;
}

function addParents(surfaces: readonly QueueSurfaceWire[], includedItems: Set<string>): boolean {
  let changed = false;
  for (const surface of surfaces) {
    if (!includedItems.has(queueItemKey(surface)) || !isQueueMember(surface)) continue;
    const parent = surfaces.find(candidate => candidate.runId === surface.parent?.runId);
    if (parent === undefined || includedItems.has(queueItemKey(parent))) continue;
    includedItems.add(queueItemKey(parent));
    changed = true;
  }
  return changed;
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
  const includedItems = new Set(
    groupQueueAttempts(surfaces.filter(matches)).map(group => group.key),
  );
  const batches = new Set(surfaces.filter(surface => includedItems.has(queueItemKey(surface)))
    .map(lookupBatchId).filter(id => id !== undefined));
  for (const surface of surfaces) {
    const batchId = lookupBatchId(surface);
    if (batchId !== undefined && batches.has(batchId)) includedItems.add(queueItemKey(surface));
  }
  let changed = true;
  while (changed) {
    const grew = addChildren(surfaces, includedItems);
    changed = addParents(surfaces, includedItems) || grew;
  }
  return surfaces.filter(surface => includedItems.has(queueItemKey(surface)));
}

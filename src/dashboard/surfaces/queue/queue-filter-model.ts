import type { StatusBucket } from '../shell/shell-model.js';
import { DISPLAY_STATUS_LABELS } from '../../../models/dashboard/status-vocabulary.js';
import { PROPOSED_STATUS, dsStatusOf } from '../shared/status/status-model.js';
import { BAND_LABEL } from './queue-bands-model.js';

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

type QueueOptions = { day: string; today: string; sort: string; order?: string; active: readonly StatusBucket[] };

export function nonDefaultOptionCount({ day, today, sort, order = 'newest', active }: QueueOptions): number {
  const filtered = active.length > 0 && !active.includes('all');
  return Number(day !== today) + Number(filtered) + Number(sort !== 'attention' || order !== 'newest');
}

export function statusFilterValue(active: readonly StatusBucket[], label: (status: StatusBucket) => string): string {
  if (active.length === 0 || active.includes('all')) return 'All';
  return active.length === 1 ? label(active[0]) : `${String(active.length)} selected`;
}

import assert from 'node:assert/strict';
import { describe,it } from 'vitest';
import {
  QUEUE_STATUS_FILTER_GROUPS, queueStatusFilterLabel, shownStatuses, statusFilterValue, toggleQueueFilter,
} from '../../../../src/dashboard/surfaces/queue/queue-filter-model.js';
import { BAND_LABEL } from '../../../../src/dashboard/surfaces/queue/queue-bands-model.js';
import { statusPillOrder } from '../../../../src/dashboard/surfaces/shell/shell-model.js';

describe('Relay presentation models', () => {
  it('offers one Status filter entry for every queue status pill', () => {
    const menuStatuses = QUEUE_STATUS_FILTER_GROUPS.flatMap(group => shownStatuses(group.statuses, ['all'], () => 1));
    assert.deepEqual(menuStatuses.toSorted(), ['all', 'needsYou', ...statusPillOrder([], 'cancelling')].toSorted());
  });

  it('groups the Status filter by the queue bands in the queue words', () => {
    const { attention, active, queued, failed, finished, cancelled } = BAND_LABEL;
    assert.deepEqual(QUEUE_STATUS_FILTER_GROUPS.map(group => group.label), [undefined, attention, active, queued, failed, finished, cancelled]);
    const needsYou = QUEUE_STATUS_FILTER_GROUPS.find(group => group.label === BAND_LABEL.attention);
    assert.ok(needsYou);
    assert.deepEqual(needsYou.statuses, ['awaiting-approval', 'blocked']);
    assert.deepEqual(QUEUE_STATUS_FILTER_GROUPS.find(group => group.label === BAND_LABEL.failed)?.statuses, ['failed', 'interrupted']);
    assert.deepEqual(QUEUE_STATUS_FILTER_GROUPS[0]?.statuses, ['all', 'needsYou']);
    assert.equal(queueStatusFilterLabel('needsYou'), 'Needs you or failed');
    assert.equal(queueStatusFilterLabel('awaiting-approval'), 'Waiting on you');
    assert.equal(queueStatusFilterLabel('interrupted'), 'Interrupted');
    assert.equal(queueStatusFilterLabel('blocked'), 'Write parked');
    assert.deepEqual(shownStatuses(['blocked', 'interrupted'], ['all'], () => 0), ['interrupted']);
    assert.deepEqual(shownStatuses(['blocked', 'interrupted'], ['blocked'], () => 0), ['blocked', 'interrupted']);
    assert.deepEqual(toggleQueueFilter(['all'], 'interrupted'), ['interrupted']);
  });

  it('combines quick filters and returns to All after removing the last one', () => {
    assert.deepEqual(toggleQueueFilter(['all'], 'needsYou'), ['needsYou']);
    assert.deepEqual(toggleQueueFilter(['needsYou'], 'running'), ['needsYou', 'running']);
    assert.deepEqual(toggleQueueFilter(['needsYou', 'running'], 'needsYou'), ['running']);
    assert.deepEqual(toggleQueueFilter(['running'], 'running'), ['all']);
    assert.deepEqual(toggleQueueFilter(['failed', 'running'], 'all'), ['all']);
  });

  it('names the Status filter on its Options row', () => {
    const label = (status: string) => status.toUpperCase();
    assert.equal(statusFilterValue(['all'], label), 'All');
    assert.equal(statusFilterValue(['failed'], label), 'FAILED');
    assert.equal(statusFilterValue(['failed', 'running'], label), '2 selected');
  });
});

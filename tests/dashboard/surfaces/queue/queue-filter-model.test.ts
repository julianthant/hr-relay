import assert from 'node:assert/strict';
import { describe,it } from 'vitest';
import {
  QUEUE_STATUS_FILTER_GROUPS, queueStatusFilterLabel, shownStatuses, statusFilterValue, toggleQueueFilter,
} from '../../../../src/dashboard/surfaces/queue/queue-filter-model.js';
import { statusPillOrder } from '../../../../src/dashboard/surfaces/shell/shell-model.js';

describe('Relay presentation models', () => {
  it('offers one Status filter entry for every queue status pill', () => {
    const menuStatuses = QUEUE_STATUS_FILTER_GROUPS.flatMap(group => shownStatuses(group.statuses, ['all'], () => 1));
    assert.deepEqual(menuStatuses.toSorted(), ['all', 'needsYou', ...statusPillOrder([], 'cancelling')].toSorted());
  });

  it('offers Interrupted immediately after Failed with its own label and filter', () => {
    const finished = QUEUE_STATUS_FILTER_GROUPS.find(group => group.label === 'Finished');
    assert.ok(finished);
    const failedIndex = finished.statuses.indexOf('failed');
    assert.notEqual(failedIndex, -1);
    assert.equal(finished.statuses[failedIndex + 1], 'interrupted');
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

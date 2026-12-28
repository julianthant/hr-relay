import assert from 'node:assert/strict';
import { it } from 'vitest';
import { setup } from '../../support/helpers/dashboard/spreadsheet-wiring-harness.js';

it('propagates a workbook list subscriber failure without reporting a failed read', async () => {
  const { adapter, client } = setup();
  const failure = new Error('Synthetic list subscriber failed');
  const release = adapter.subscribe(() => {
    if (!adapter.snapshot().refreshing && !adapter.snapshot().error) throw failure;
  });
  await assert.rejects(adapter.list(), error => error === failure);
  release();
  assert.equal(adapter.snapshot().error, '');
  assert.equal(adapter.snapshot().files[0].id, 'saved');
  assert.equal(client.workbookList.mock.calls.length, 1);
});

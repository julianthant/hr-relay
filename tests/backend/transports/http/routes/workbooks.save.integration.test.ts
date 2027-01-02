import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { createSpreadsheetWiringAdapter } from '../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { encodeEditableWorkbook } from '../../../../../src/models/dashboard/workbooks.js';
import { initializeMissingColumnBindings } from '../../../../../src/rules/spreadsheets/column-mapping.js';
import { disposeHttpRouteHarness, harness } from '../../../../support/helpers/backend/http-route-harness.js';
import { workbook, workbookClient } from '../../../../support/helpers/backend/workbook-save-harness.js';

afterEach(disposeHttpRouteHarness);

it('holds a mapping save across read-only reloads after real receipt publication fails', async () => {
  const h = await harness(), client = workbookClient(h.app);
  using raw = new DatabaseSync(join(h.stateRoot, 'state.db'));
  const first = await client.workbookCreate(workbook), id = first.libraryId, proof = vi.fn((libraryId: string) => client.workbookSaveState(libraryId));
  const adapter = createSpreadsheetWiringAdapter({ ...client, workbookSaveState: proof });
  await adapter.open(id);
  const mapped = initializeMissingColumnBindings(first.workbook, 'sheet');
  adapter.change(id, mapped, true);
  raw.exec("CREATE TRIGGER injected_receipt_failure BEFORE UPDATE OF receipt_json ON workbook_operations BEGIN SELECT RAISE(ABORT,'injected'); END");
  assert.equal((await adapter.save(id, mapped)).state, 'uncertain');
  const held = adapter.draft(id), queue = raw.prepare('SELECT * FROM workbook_operations WHERE workbook_id=?');
  const admitted = queue.all(id);
  assert.deepEqual(admitted.map(row => row.receipt_json), [null]);
  raw.exec('DROP TRIGGER injected_receipt_failure');
  for (let reload = 0; reload < 2; reload++) assert.equal((await adapter.reconcileSave(id, () => true)).state, 'uncertain');
  assert.equal(adapter.draft(id), held);
  assert.equal(adapter.close(id), false);
  assert.deepEqual(proof.mock.calls, [[id], [id]]);
  assert.deepEqual(queue.all(id), admitted);
  assert.deepEqual(await client.workbookOpen(id), first);
  h.database.authority.workbooks.drain(id);
  assert.deepEqual(await adapter.reconcileSave(id, () => true), { state: 'confirmed', version: first.version + 1 });
  assert.deepEqual(encodeEditableWorkbook(adapter.draft(id)?.document), encodeEditableWorkbook(mapped));
  assert.equal(adapter.close(id), true);
});

it('rejects a delayed Save after Reload adopts a competing version without dispatching another write', async () => {
  const h = await harness();
  const competitor = workbookClient(h.app);
  const first = await competitor.workbookCreate(workbook);
  const id = first.libraryId;
  const store = h.database.authority.workbooks;
  const beforeSave = store.journal(id);
  const writes: Request[] = [];
  const client = workbookClient(h.app, async request => {
    if (request.method === 'GET') return h.app.request(request);
    writes.push(request);
    throw new Error('Save response unavailable');
  });
  const adapter = createSpreadsheetWiringAdapter(client);
  await adapter.open(id);
  const mapped = initializeMissingColumnBindings(first.workbook, 'sheet');
  adapter.change(id, mapped, true);
  assert.equal((await adapter.save(id, mapped)).state, 'uncertain');
  assert.equal(adapter.draft(id)?.phase, 'unconfirmed');
  assert.equal(adapter.close(id), false);
  assert.equal(writes.length, 1);
  const original = writes[0];
  assert.equal(original.method, 'POST');
  assert.equal(new URL(original.url).pathname, `/api/v1/workbooks/${id}/save`);
  assert.deepEqual(await original.clone().json(), { expectedVersion: first.version, workbook: encodeEditableWorkbook(mapped) });
  assert.deepEqual(store.read(id), first);
  assert.deepEqual(store.journal(id), beforeSave);
  assert.equal(store.hasQueuedOperation(id), false);

  const winner = await competitor.workbookSave(id, first.version, { ...first.workbook, name: 'Competing.xlsx' });
  assert.equal(winner.version, first.version + 1);
  assert.deepEqual(store.read(id), winner);
  const journal = store.journal(id);
  assert.deepEqual(await adapter.reconcileSave(id, () => true), { state: 'reloaded', version: winner.version });
  assert.equal(adapter.draft(id)?.phase, 'saved');
  assert.deepEqual(adapter.draft(id)?.document, winner.workbook);
  assert.deepEqual(store.journal(id), journal);
  assert.equal(writes.length, 1);

  const conflict = await h.app.request(original);
  assert.equal(conflict.status, 409);
  expect(await conflict.json()).toMatchObject({ code: 'WORKBOOK_VERSION_CONFLICT' });
  assert.deepEqual(store.read(id), winner);
  assert.deepEqual(await client.workbookOpen(id), winner);
  assert.equal(writes.length, 1);
});

it('refuses a delayed mapping Save after an identical competing Save commits and keeps the competing receipt', async () => {
  const h = await harness(), store = h.database.authority.workbooks, competitor = workbookClient(h.app);
  const first = await competitor.workbookCreate(workbook), id = first.libraryId;
  const mapped = initializeMissingColumnBindings(first.workbook, 'sheet');
  const writes: Request[] = [];
  const adapter = createSpreadsheetWiringAdapter(workbookClient(h.app, async request => {
    if (request.method === 'GET') return h.app.request(request);
    writes.push(request);
    throw new Error('Save response unavailable');
  }));
  await adapter.open(id);
  adapter.change(id, mapped, true);
  assert.equal((await adapter.save(id, mapped)).state, 'uncertain');
  assert.equal(writes.length, 1);
  const original = writes[0];
  assert.equal(original.method, 'POST');
  assert.equal(new URL(original.url).pathname, `/api/v1/workbooks/${id}/save`);
  assert.deepEqual(await original.clone().json(), { expectedVersion: first.version, workbook: encodeEditableWorkbook(mapped) });
  assert.deepEqual(store.journal(id), []);
  assert.equal(store.hasQueuedOperation(id), false);

  const winner = await competitor.workbookSave(id, first.version, mapped);
  assert.equal(winner.version, first.version + 1);
  assert.deepEqual(encodeEditableWorkbook(winner.workbook), encodeEditableWorkbook(mapped));
  const journal = store.journal(id);
  assert.deepEqual(journal.map(receipt => [receipt.state, receipt.version]), [['applied', winner.version]]);

  assert.deepEqual(await adapter.reconcileSave(id, () => true), { state: 'confirmed', version: winner.version });
  assert.equal(adapter.draft(id)?.phase, 'saved');
  assert.deepEqual(encodeEditableWorkbook(adapter.draft(id)?.document), encodeEditableWorkbook(winner.workbook));
  assert.deepEqual(store.read(id), winner);
  assert.deepEqual(store.journal(id), journal);
  assert.equal(store.hasQueuedOperation(id), false);
  assert.equal(writes.length, 1);

  const conflict = await h.app.request(original);
  assert.equal(conflict.status, 409);
  expect(await conflict.json()).toMatchObject({ code: 'WORKBOOK_VERSION_CONFLICT' });
  assert.deepEqual(store.read(id), winner);
  const delivered = store.journal(id);
  assert.equal(delivered.length, 2);
  assert.deepEqual(delivered[0], journal[0]);
  assert.notEqual(delivered[1].operationId, journal[0].operationId);
  expect(delivered[1]).toMatchObject({ state: 'refused', reason: 'version-conflict', version: winner.version, changes: [] });
  assert.equal(store.hasQueuedOperation(id), false);
  assert.equal(writes.length, 1);
});

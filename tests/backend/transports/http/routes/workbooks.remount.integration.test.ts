// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import { useWorkbookSession } from '../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { WireErrorSchema } from '../../../../../src/models/dashboard/primitives.js';
import { encodeEditableWorkbook } from '../../../../../src/models/dashboard/workbooks.js';
import { initializeMissingColumnBindings } from '../../../../../src/rules/spreadsheets/column-mapping.js';
import { disposeHttpRouteHarness, harness } from '../../../../support/helpers/backend/http-route-harness.js';
import { workbook, workbookClient } from '../../../../support/helpers/backend/workbook-save-harness.js';

afterEach(disposeHttpRouteHarness);

async function mountSession(client: ReturnType<typeof workbookClient>) {
  const root = createRoot(document.createElement('div'));
  let session: ReturnType<typeof useWorkbookSession> | undefined;
  function Session() {
    session = useWorkbookSession(client);
    return null;
  }
  await act(async () => root.render(createElement(Session)));
  assert.ok(session);
  return { session, unmount: () => act(async () => root.unmount()) };
}

it('confirms a lost save acknowledgement by read on same-client remount', async () => {
  const h = await harness();
  const first = await workbookClient(h.app).workbookCreate(workbook);
  const id = first.libraryId;
  const path = `/api/v1/workbooks/${encodeURIComponent(id)}`;
  const store = h.database.authority.workbooks;
  const posts: string[] = [];
  const reads: string[] = [];
  let blockReadback = false;
  let blockedReads = 0;
  const client = workbookClient(h.app, async request => {
    const url = new URL(request.url);
    if (request.method === 'POST') {
      posts.push(url.pathname);
      const response = await h.app.request(request);
      if (url.pathname === `${path}/save` && response.ok) {
        blockReadback = true;
        throw new Error('Save acknowledgement lost');
      }
      return response;
    }
    if (request.method === 'GET' && url.pathname === path) {
      reads.push(url.search);
      if (blockReadback && url.search === '') {
        blockedReads++;
        throw new Error('Readback unavailable until remount');
      }
    }
    return h.app.request(request);
  });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    const before = await mountSession(client);
    const mapped = initializeMissingColumnBindings(first.workbook, 'sheet');
    try {
      await before.session.open(id);
      before.session.change(id, mapped, true);
      assert.equal((await before.session.save(id, mapped)).state, 'uncertain');
      assert.equal(before.session.draft(id)?.phase, 'unconfirmed');
      assert.deepEqual(posts, [`${path}/save`]);
      assert.deepEqual(reads, ['', '', '', '']);
      assert.equal(blockedReads, 3);
    } finally {
      await before.unmount();
    }
    const committed = store.read(id);
    assert.ok(committed);
    assert.equal(committed.version, first.version + 1);
    assert.deepEqual(encodeEditableWorkbook(committed.workbook), encodeEditableWorkbook(mapped));
    const journal = store.journal(id);
    const after = await mountSession(client);
    try {
      assert.equal(after.session.draft(id)?.phase, 'unconfirmed');
      assert.equal(after.session.close(id), false);
      blockReadback = false;
      assert.deepEqual(await after.session.reconcileSave(id, () => true), { state: 'confirmed', version: committed.version });
      const draft = after.session.draft(id);
      assert.equal(draft?.phase, 'saved');
      assert.equal(draft.opened.version, committed.version);
      assert.deepEqual(encodeEditableWorkbook(draft.document), encodeEditableWorkbook(mapped));
      assert.equal(after.session.close(id), true);
      assert.deepEqual(reads, ['', '', '', '', '']);
      assert.equal(blockedReads, 3);
      assert.deepEqual(posts, [`${path}/save`]);
      assert.deepEqual(store.read(id), committed);
      assert.deepEqual(store.journal(id), journal);
    } finally {
      await after.unmount();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

async function mountLostSave(h: Awaited<ReturnType<typeof harness>>, deliver?: (request: Request) => Promise<void>) {
  const first = await workbookClient(h.app).workbookCreate(workbook);
  const id = first.libraryId;
  const path = `/api/v1/workbooks/${encodeURIComponent(id)}`;
  const mapped = initializeMissingColumnBindings(first.workbook, 'sheet');
  const writes: Request[] = [];
  const reads: string[] = [];
  const client = workbookClient(h.app, async request => {
    const url = new URL(request.url);
    if (request.method === 'GET') {
      if (url.pathname === path) reads.push(url.search);
      return h.app.request(request);
    }
    writes.push(request);
    await deliver?.(request.clone());
    throw new Error('Save response unavailable');
  });
  const before = await mountSession(client);
  try {
    await before.session.open(id);
    before.session.change(id, mapped, true);
    assert.equal((await before.session.save(id, mapped)).state, 'uncertain');
    assert.deepEqual(reads, ['', '']);
    assert.equal(writes.length, 1);
    const original = writes[0];
    assert.equal(original.method, 'POST');
    assert.equal(new URL(original.url).pathname, `${path}/save`);
    assert.deepEqual(await original.clone().json(), { expectedVersion: first.version, workbook: encodeEditableWorkbook(mapped) });
    const held = before.session.draft(id);
    assert.equal(held?.phase, 'unconfirmed');
    assert.equal(held.opened?.version, first.version);
    assert.equal(held.intent.expectedVersion, first.version);
    assert.deepEqual(encodeEditableWorkbook(held.document), encodeEditableWorkbook(mapped));
    assert.equal(before.session.close(id), false);
    return { first, id, mapped, client, original, writes, reads, held };
  } finally {
    await before.unmount();
  }
}

async function checkReloads(h: Awaited<ReturnType<typeof harness>>, deliver?: (request: Request) => Promise<void>) {
  const store = h.database.authority.workbooks;
  using raw = new DatabaseSync(join(h.stateRoot, 'state.db'));
  const queue = raw.prepare('SELECT * FROM workbook_operations WHERE workbook_id=?');
  const pending = await mountLostSave(h, deliver);
  const { client, id, first, held, reads, writes, original } = pending;
  const admitted = queue.all(id);
  assert.deepEqual(admitted.map(row => row.receipt_json), deliver ? [null] : []);
  const expected = encodeEditableWorkbook(pending.mapped);
  assert.deepEqual(store.read(id), first);
  const after = await mountSession(client);
  try {
    assert.equal(after.session.draft(id), held);
    for (let reload = 0; reload < 2; reload++) {
      const start = reads.length;
      assert.equal((await after.session.reconcileSave(id, () => true)).state, 'uncertain');
      assert.deepEqual(reads.slice(start), ['']);
      assert.equal(after.session.draft(id), held);
      assert.equal(held.phase, 'unconfirmed');
      assert.deepEqual(encodeEditableWorkbook(held.document), expected);
      assert.deepEqual(encodeEditableWorkbook(held.intent.draft), expected);
      assert.equal(after.session.close(id), false);
      assert.deepEqual(writes, [original]);
      assert.deepEqual(store.read(id), first);
      assert.deepEqual(queue.all(id), admitted);
      assert.deepEqual(await client.workbookSaveState(id), {
        libraryId: id, createdAt: first.createdAt, version: first.version, hasQueuedOperation: Boolean(deliver),
      });
    }
    return { ...pending, after };
  } catch (error) {
    await after.unmount();
    throw error;
  }
}

async function confirmByRead(h: Awaited<ReturnType<typeof harness>>, pending: Awaited<ReturnType<typeof checkReloads>>) {
  const { id, first, mapped, writes, original, reads, after } = pending;
  const store = h.database.authority.workbooks;
  const committed = store.read(id);
  assert.ok(committed);
  assert.equal(committed.version, first.version + 1);
  assert.deepEqual(encodeEditableWorkbook(committed.workbook), encodeEditableWorkbook(mapped));
  assert.equal(store.hasQueuedOperation(id), false);
  const journal = store.journal(id);
  assert.equal(journal.length, 1);
  assert.equal(journal[0].state, 'applied');
  const start = reads.length;
  assert.deepEqual(await after.session.reconcileSave(id, () => true), { state: 'confirmed', version: committed.version });
  assert.deepEqual(reads.slice(start), ['']);
  const draft = after.session.draft(id);
  assert.equal(draft?.phase, 'saved');
  assert.deepEqual(draft.opened, committed);
  assert.deepEqual(encodeEditableWorkbook(draft.document), encodeEditableWorkbook(mapped));
  assert.equal(after.session.close(id), true);
  assert.deepEqual(writes, [original]);
  assert.deepEqual(store.read(id), committed);
  assert.deepEqual(store.journal(id), journal);
}

it('holds a delayed mapping Save through remount and empty-queue Reloads until the original POST commits', async () => {
  const h = await harness();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    const pending = await checkReloads(h);
    try {
      assert.equal(pending.original.bodyUsed, false);
      const reply = await h.app.request(pending.original);
      assert.equal(reply.status, 200);
      await confirmByRead(h, pending);
    } finally {
      await pending.after.unmount();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

it('holds a mapping Save after a lost receipt failure response until explicit drain and readback', async () => {
  const h = await harness();
  using raw = new DatabaseSync(join(h.stateRoot, 'state.db'));
  const failures: Response[] = [];
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  try {
    const pending = await checkReloads(h, async request => {
      raw.exec("CREATE TRIGGER injected_receipt_failure BEFORE UPDATE OF receipt_json ON workbook_operations BEGIN SELECT RAISE(ABORT,'injected'); END");
      try {
        failures.push(await h.app.request(request));
      } finally {
        raw.exec('DROP TRIGGER injected_receipt_failure');
      }
    });
    try {
      assert.equal(failures.length, 1);
      assert.equal(failures[0].status, 500);
      assert.equal(WireErrorSchema.parse(await failures[0].json()).code, 'WORKBOOK_STORAGE_FAILED');
      h.database.authority.workbooks.drain(pending.id);
      await confirmByRead(h, pending);
    } finally {
      await pending.after.unmount();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});

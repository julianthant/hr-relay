// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, it, vi } from 'vitest';
import { useWorkbookSession } from '../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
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

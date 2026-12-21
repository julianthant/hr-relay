import assert from 'node:assert/strict';
import { vi } from 'vitest';
import type { DashboardClient } from '../../../../../src/dashboard/client/index.js';
import { DashboardClientError } from '../../../../../src/dashboard/client/errors.js';
import { sheetsStoryServer } from '../../../../support/fixtures/dashboard/spreadsheets-story-fixtures.js';

type SetupReply = { kind: 'lost'; committed: boolean } | { kind: 'not-admitted' };
type SetupView = {
  host: HTMLElement;
  render: (client: DashboardClient) => PromiseLike<void>;
  click: (element: Element | null | undefined) => PromiseLike<void>;
  button: (name: string) => Element | undefined;
};

async function setupReplyFixture(reply: SetupReply) {
  const { client } = sheetsStoryServer({ seed: 'few' });
  const initial = await client.workbookOpen('plain');
  let queued: Parameters<DashboardClient['workbookSave']> | undefined;
  const proof = vi.fn<DashboardClient['workbookSaveState']>(async id => {
    const { libraryId, version, createdAt } = await client.workbookOpen(id);
    return { libraryId, version, createdAt, hasQueuedOperation: queued !== undefined };
  });
  const served = { ...client, workbookSaveState: proof };
  const open = vi.spyOn(served, 'workbookOpen').mockImplementation(async id => {
    const workbook = await client.workbookOpen(id);
    if (workbook.version > initial.version) return workbook;
    const sheets = workbook.workbook.sheets.map(sheet => ({ ...sheet, columnBindings: undefined }));
    return { ...workbook, workbook: { ...workbook.workbook, sheets } };
  });
  const save = vi.spyOn(served, 'workbookSave').mockImplementationOnce(async (...args) => {
    open.mockRejectedValueOnce(new Error('Readback unavailable'));
    if (reply.kind === 'not-admitted') {
      throw new DashboardClientError({ kind: 'http', status: 500, code: 'WORKBOOK_STORAGE_FAILED', message: 'Save finished before admission.' });
    }
    if (reply.committed) await client.workbookSave(...args);
    else queued = args;
    throw new Error('Save reply lost');
  });
  const settleQueuedSave = async () => {
    assert.deepEqual(queued, save.mock.calls[0]);
    assert.ok(queued);
    const saved = await client.workbookSave(...queued);
    queued = undefined;
    assert.equal(saved.version, initial.version + 1);
  };
  return { served, initial, open, save, proof, settleQueuedSave, readSaved: () => client.workbookOpen(initial.libraryId) };
}

export async function exerciseSetupReply({ host, render, click, button }: SetupView, reply: SetupReply) {
  const { served, initial, open, save, proof, settleQueuedSave, readSaved } = await setupReplyFixture(reply);
  await render(served);
  const row = () => host.querySelector('li[aria-label="Onboarding list.xlsx"]');
  const preview = () => host.querySelector('section[aria-label="Preview"]');
  const reload = () => button('Reload saved columns');
  const setup = () => button('Set up column mapping');
  const assertHeld = () => {
    assert.ok(preview());
    assert.ok(reload());
    assert.equal(setup(), undefined);
    assert.doesNotMatch(document.body.textContent ?? '', /Back again to discard/u);
    assert.equal(save.mock.calls.length, 1);
  };
  await vi.waitFor(() => assert.ok(row()));
  await click(row());
  await click(setup());
  await vi.waitFor(assertHeld);
  await click(button('Back'));
  await click(button('Back'));
  assertHeld();
  assert.equal(open.mock.calls.length, 2);
  await click(reload());
  const lost = reply.kind === 'lost';
  const committedLate = lost && !reply.committed;
  if (committedLate) {
    assert.match(document.body.textContent ?? '', /The earlier column save is still unconfirmed/u);
    assert.equal((await readSaved()).version, initial.version);
    await click(button('Back'));
    await click(button('Back'));
    assertHeld();
    assert.equal(open.mock.calls.length, 3);
    assert.deepEqual(proof.mock.calls, []);
    await settleQueuedSave();
    await click(reload());
  }
  assert.match(document.body.textContent ?? '', lost ? /Column save confirmed/u : /The earlier save remains unconfirmed/u);
  assert.equal(reload(), undefined);
  assert.equal(save.mock.calls.length, 1);
  assert.deepEqual(proof.mock.calls, lost ? [] : [[initial.libraryId]]);
  await click(button('Back'));
  assert.equal(preview(), null);
  await click(row());
  await vi.waitFor(() => assert.ok(preview()));
  assert.equal(reload(), undefined);
  assert.equal(Boolean(setup()), !lost);
  assert.equal(open.mock.calls.length, committedLate ? 5 : 4);
  assert.equal(save.mock.calls.length, 1);
}

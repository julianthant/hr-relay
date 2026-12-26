import assert from 'node:assert/strict';
import { vi } from 'vitest';
import type { DashboardClient } from '../../../../../src/dashboard/client/index.js';
import { DashboardClientError } from '../../../../../src/dashboard/client/errors.js';
import { encodeEditableWorkbook, WorkbookSaveRequestSchema } from '../../../../../src/models/dashboard/workbooks.js';
import { sheetsStoryServer } from '../../../../support/fixtures/dashboard/spreadsheets-story-fixtures.js';

type SetupReply = { kind: 'lost'; committed: boolean } | { kind: 'not-admitted' | 'queued' };
type SetupView = {
  host: HTMLElement;
  render: (client: DashboardClient) => PromiseLike<void>;
  click: (element: Element | null | undefined) => PromiseLike<void>;
  button: (name: string) => Element | undefined;
};
type OpenedWorkbook = Awaited<ReturnType<DashboardClient['workbookOpen']>>;
type Post = { path: string; body: RequestInit['body'] };
type Requests = { posts: Post[]; reads: string[] };

const onboarding = 'Onboarding list.xlsx';
const other = 'Department roster.xlsx';
const savePath = '/api/v1/workbooks/plain/save';
const libraryRow = (host: HTMLElement, name = onboarding) => host.querySelector(`li[aria-label="${name}"]`);
const previewOf = (host: HTMLElement) => host.querySelector('section[aria-label="Preview"]');
const menuItem = (role: string, text: string) => [...document.body.querySelectorAll(`[role="${role}"]`)].find(item => item.textContent?.trim() === text);
const pageText = () => document.body.textContent ?? '';
const focused = (element: Element | null | undefined, label: string) => assert.equal(document.activeElement === element, true, `${label} has focus`);
const hidden = (element: Element | undefined, label: string) => assert.equal(element === undefined, true, `${label} is hidden`);
const gone = (element: Element | null | undefined, label: string) => assert.equal(element === null, true, `${label} is not rendered`);

async function returnToLibrary({ host, click }: SetupView, control: Element | undefined | null, name = onboarding) {
  assert.ok(control instanceof HTMLElement, 'Return control is rendered');
  control.focus();
  await click(control);
  gone(previewOf(host), 'Preview after returning to the library');
  const row = libraryRow(host, name);
  assert.ok(row, `${name} row is listed`);
  focused(row, `${name} row`);
}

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
    if (reply.kind !== 'lost') {
      if (reply.kind === 'queued') queued = args;
      throw new DashboardClientError({ kind: 'http', status: 500, code: 'WORKBOOK_STORAGE_FAILED', message: 'Storage failed.' });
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

type ReplyFixture = Awaited<ReturnType<typeof setupReplyFixture>>;
type ReplyProbe = ReturnType<typeof setupProbe>;

function setupProbe({ host, button }: SetupView, { save }: ReplyFixture) {
  const probe = {
    row: () => libraryRow(host),
    preview: () => previewOf(host),
    reload: () => button('Reload columns'),
    setup: () => button('Set up columns'),
    assertHeld: () => {
      assert.ok(probe.preview(), 'Preview stays open while the save is held');
      assert.ok(probe.reload(), 'Reload columns is offered while the save is held');
      hidden(probe.setup(), 'Set up columns while the save is held');
      assert.doesNotMatch(pageText(), /Back again to discard/u);
      assert.equal(save.mock.calls.length, 1);
    },
  };
  return probe;
}

async function leaveAndReopen(view: SetupView, probe: ReplyProbe) {
  await returnToLibrary(view, view.button('Spreadsheets'));
  await view.click(probe.row());
  probe.assertHeld();
}

async function settleLateCommit(view: SetupView, probe: ReplyProbe, fixture: ReplyFixture) {
  assert.match(pageText(), /Save not confirmed/u);
  assert.equal((await fixture.readSaved()).version, fixture.initial.version);
  await leaveAndReopen(view, probe);
  await leaveAndReopen(view, probe);
  assert.equal(fixture.open.mock.calls.length, 3);
  assert.deepEqual(fixture.proof.mock.calls, []);
  await fixture.settleQueuedSave();
  await view.click(probe.reload());
}

async function assertReconciledAndReopened(view: SetupView, probe: ReplyProbe, fixture: ReplyFixture, { lost, committedLate }: { lost: boolean; committedLate: boolean }) {
  const { initial, open, save, proof } = fixture;
  assert.match(pageText(), lost ? /Column save confirmed/u : /Earlier column save not confirmed/u);
  if (!lost) gone(document.querySelector('[data-slot="toast-title"]'), 'Unconfirmed setup toast');
  hidden(probe.reload(), 'Reload columns after reconciliation');
  assert.equal(save.mock.calls.length, 1);
  assert.deepEqual(proof.mock.calls, lost ? [] : [[initial.libraryId]]);
  await view.click(view.button('Spreadsheets'));
  gone(probe.preview(), 'Preview after Back');
  await view.click(probe.row());
  await vi.waitFor(() => assert.ok(probe.preview(), 'Preview reopens'));
  hidden(probe.reload(), 'Reload columns after reopening');
  assert.equal(Boolean(probe.setup()), !lost, 'Set up columns is offered only after non-admission');
  assert.equal(open.mock.calls.length, committedLate ? 5 : 4);
  assert.equal(save.mock.calls.length, 1);
}

export async function exerciseSetupReply(view: SetupView, reply: SetupReply) {
  const fixture = await setupReplyFixture(reply);
  const probe = setupProbe(view, fixture);
  await view.render(fixture.served);
  await vi.waitFor(() => assert.ok(probe.row(), `${onboarding} row is listed`));
  await view.click(probe.row());
  await view.click(probe.setup());
  await vi.waitFor(probe.assertHeld);
  await leaveAndReopen(view, probe);
  await leaveAndReopen(view, probe);
  assert.equal(fixture.open.mock.calls.length, 2);
  await view.click(probe.reload());
  if (reply.kind === 'queued') {
    probe.assertHeld();
    assert.deepEqual(fixture.proof.mock.calls, [[fixture.initial.libraryId]]);
    await leaveAndReopen(view, probe);
    assert.equal((await fixture.readSaved()).version, fixture.initial.version);
    return;
  }
  const lost = reply.kind === 'lost';
  const committedLate = lost && !reply.committed;
  if (committedLate) await settleLateCommit(view, probe, fixture);
  await assertReconciledAndReopened(view, probe, fixture, { lost, committedLate });
}

function recordRequest({ posts, reads }: Requests, url: URL, init?: RequestInit) {
  const path = url.pathname;
  if (init?.method === 'POST') {
    posts.push({ path, body: init.body });
    if (path === savePath) throw new TypeError('Synthetic pre-admission drop');
  }
  if (path === '/api/v1/workbooks/plain') reads.push(url.search);
}

function droppedProbe({ host, button }: SetupView) {
  const reload = () => button('Reload columns');
  return {
    reload,
    picker: () => host.querySelector('button[aria-label="Employee ID column, Employee ID"]'),
    assertHeld: () => {
      assert.ok(previewOf(host), 'Preview stays open while the dropped save is held');
      assert.ok(reload(), 'Reload columns is offered while the dropped save is held');
      const columns = host.querySelector('aside[aria-label="Columns"]');
      assert.match(columns?.textContent ?? '', /Employee IDNot mapped/u);
      gone(columns?.querySelector('[data-mapping-field]'), 'Mapped field marker');
      hidden(button('Use for all 3 worksheets'), 'Use for all 3 worksheets');
    },
  };
}

type DroppedProbe = ReturnType<typeof droppedProbe>;

async function dropMappingSave(view: SetupView, client: DashboardClient, probe: DroppedProbe) {
  await view.render(client);
  await vi.waitFor(() => assert.ok(libraryRow(view.host), `${onboarding} row is listed`));
  await view.click(libraryRow(view.host));
  await vi.waitFor(() => assert.ok(probe.picker(), 'Employee ID picker is rendered'));
  assert.ok(view.button('Use for all 3 worksheets'), 'Use for all 3 worksheets is offered before the drop');
  await view.click(probe.picker());
  await view.click(menuItem('menuitemradio', 'None'));
  await vi.waitFor(probe.assertHeld);
}

async function visitOtherWorkbook(view: SetupView, probe: DroppedProbe) {
  await returnToLibrary(view, view.button('Spreadsheets'));
  await view.click(libraryRow(view.host, other));
  await vi.waitFor(() => assert.ok(view.host.querySelector(`[role="group"][aria-label="${other}"] section[aria-label="Preview"]`), `${other} preview opens`));
  hidden(probe.reload(), `Reload columns on ${other}`);
  await returnToLibrary(view, view.button('Spreadsheets'), other);
}

async function reloadUnchanged(view: SetupView, probe: DroppedProbe, reads: readonly string[]) {
  await view.click(probe.reload());
  probe.assertHeld();
  focused(view.button('Spreadsheets'), 'Back after Reload');
  assert.match(pageText(), /Save not confirmed/u);
  assert.deepEqual(reads, ['', '', '', '']);
}

async function refuseDeletion(view: SetupView) {
  await returnToLibrary(view, view.host.querySelector('nav[aria-label="Breadcrumb"] button'));
  await view.click(view.host.querySelector(`button[aria-label="Actions for ${onboarding}"]`));
  await view.click(menuItem('menuitem', 'Delete'));
  await view.click(view.button('Delete spreadsheet'));
  assert.match(pageText(), /Save or close the open draft first/u);
  assert.doesNotMatch(pageText(), /Runs keep their results/u);
  assert.equal(document.querySelector('[role="dialog"] [role="alert"]')?.textContent, 'Save or close the open draft first');
}

function assertSingleDroppedPost(posts: readonly Post[], initial: OpenedWorkbook) {
  assert.equal(posts.length, 1);
  const [post] = posts;
  assert.ok(post, 'The dropped save POST was recorded');
  const { path, body } = post;
  assert.equal(path, savePath);
  assert.ok(typeof body === 'string', 'The dropped save POST body is a JSON string');
  const request = WorkbookSaveRequestSchema.parse(JSON.parse(body));
  assert.equal(request.expectedVersion, initial.version);
  assert.equal(request.workbook.libraryId, initial.libraryId);
  assert.equal(request.workbook.sheets[0].columnBindings?.[0].fieldId, null);
  assert.deepEqual(request.workbook.sheets.map(sheet => sheet.rows), encodeEditableWorkbook(initial.workbook).sheets.map(sheet => sheet.rows));
}

export async function exerciseDroppedSave(view: SetupView) {
  const requests: Requests = { posts: [], reads: [] };
  const { client } = sheetsStoryServer({ beforeRequest: (url, init) => recordRequest(requests, url, init) });
  const initial = await client.workbookOpen('plain');
  const probe = droppedProbe(view);
  await dropMappingSave(view, client, probe);
  await visitOtherWorkbook(view, probe);
  await view.click(libraryRow(view.host));
  probe.assertHeld();
  focused(view.button('Spreadsheets'), 'Back after reopening the held workbook');
  assert.deepEqual(requests.reads, ['', '', '']);
  await reloadUnchanged(view, probe, requests.reads);
  await refuseDeletion(view);
  assertSingleDroppedPost(requests.posts, initial);
  assert.deepEqual(await client.workbookOpen('plain'), initial);
}

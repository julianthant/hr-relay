// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { it, vi } from 'vitest';
import { DashboardClientError } from '../../../../../src/dashboard/client/errors.js';
import type { DashboardClient } from '../../../../../src/dashboard/client/index.js';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { DashboardAccessContext } from '../../../../../src/dashboard/state/client-context-model.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import { SheetsV2 } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js';
import { sheetsStoryServer } from '../../../../support/fixtures/dashboard/spreadsheets-story-fixtures.js';

type Opened = Awaited<ReturnType<DashboardClient['workbookOpen']>>;

function previewRead(opened: Opened, windowed: boolean): Opened {
  if (!windowed) return opened;
  return { ...opened, workbook: { ...opened.workbook, sheets: opened.workbook.sheets.map(sheet => ({
    ...sheet,
    rows: [sheet.rows[0], ...Array.from({ length: 48 }, (_, row) => ({ ...sheet.rows[1 + row % 4], id: `synthetic-row-${row}` }))],
  })) } };
}

function replacementRead(opened: Opened, reorder: boolean): Opened {
  const copy = structuredClone(opened);
  const sheets = copy.workbook.sheets.map(sheet => reorder ? { ...sheet, rows: [sheet.rows[0], ...sheet.rows.slice(1).reverse()] } : sheet);
  return { ...copy, version: copy.version + 2, workbook: { ...copy.workbook, sheets } };
}

const click = (element: Element | null | undefined) => {
  assert.ok(element);
  return act(async () => { (element as HTMLElement).click(); });
};

it.each([
  { mode: 'small', windowed: false, reorder: true },
  { mode: 'windowed', windowed: true, reorder: false },
])('drops stale Copy from a $mode preview after an unproved reload', async ({ windowed, reorder }) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const write = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const { client } = sheetsStoryServer({ seed: 'few' });
  const original = previewRead(await client.workbookOpen('plain'), windowed);
  const pending = Promise.withResolvers<Opened>();
  const unavailable = new Error('Synthetic read unavailable');
  const open = vi.fn<DashboardClient['workbookOpen']>(libraryId => client.workbookOpen(libraryId)).mockResolvedValueOnce(original);
  const save = vi.fn<DashboardClient['workbookSave']>((...args) => client.workbookSave(...args)).mockReturnValueOnce(pending.promise);
  const served = { ...client, workbookOpen: open, workbookSave: save };
  const button = (name: string) => [...host.querySelectorAll('button')].find(node => node.textContent?.trim() === name);
  const viewport = () => host.querySelector<HTMLElement>('[role="region"][aria-label="Worksheet cells"]');
  const cell = () => viewport()?.querySelector('tbody tr:not([aria-hidden]) td:nth-child(2)');
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client: served, children:
      createElement(DashboardAccessContext.Provider, { value: 'installed' },
        createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(SheetsV2)))),
    })));
    const row = () => host.querySelector('li[aria-label="Onboarding list.xlsx"]');
    await vi.waitFor(() => assert.ok(row()));
    await click(row());
    const field = () => host.querySelector('button[aria-label="Employee ID column, Employee ID"]');
    await vi.waitFor(() => assert.ok(field()));
    await click(field());
    await click([...document.body.querySelectorAll('[role="menuitemradio"]')].find(node => node.textContent?.trim() === 'None'));
    await vi.waitFor(() => assert.equal(save.mock.calls.length, 1));

    const preview = viewport(), picked = cell();
    assert.ok(preview && picked);
    await act(async () => {
      preview.scrollTop = 56;
      preview.dispatchEvent(new Event('scroll'));
      picked.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
      window.dispatchEvent(new MouseEvent('mouseup'));
    });
    assert.equal(picked.getAttribute('data-selected'), 'true');
    assert.ok(button('Copy'));
    open.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
    await act(async () => pending.reject(new Error('Synthetic save reply lost')));
    await vi.waitFor(() => assert.ok(button('Reload saved columns')));
    await click(button('Reload saved columns'));
    assert.ok(button('Reload saved columns'));
    assert.equal(picked.getAttribute('data-selected'), 'true');

    const reload = Promise.withResolvers<Opened>();
    open.mockReturnValueOnce(reload.promise);
    await click(button('Reload saved columns'));
    await act(async () => { preview.focus(); });
    await act(async () => reload.resolve(replacementRead(original, reorder)));
    await vi.waitFor(() => assert.equal(button('Reload saved columns'), undefined));
    assert.equal(viewport(), preview);
    assert.equal(preview.scrollTop, 56);
    assert.equal(document.activeElement, preview);
    assert.equal(preview.querySelector('[data-selected="true"]'), null);
    assert.equal(button('Copy'), undefined);
    const shortcut = new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true, cancelable: true });
    await act(async () => preview.dispatchEvent(shortcut));
    assert.equal(shortcut.defaultPrevented, false);
    assert.equal(write.mock.calls.length, 0);
    assert.equal(save.mock.calls.length, 1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
    vi.unstubAllGlobals();
  }
});

async function withOnboarding(client: DashboardClient, exercise: (view: {
  host: HTMLElement; row: () => Element | null; button: (name: string) => HTMLButtonElement | undefined;
}) => Promise<void>) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const row = () => host.querySelector('li[aria-label="Onboarding list.xlsx"]');
  const button = (name: string) => [...host.querySelectorAll('button')].find(node => node.textContent?.trim() === name);
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client, children:
      createElement(DashboardAccessContext.Provider, { value: 'installed' },
        createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(SheetsV2)))),
    })));
    await vi.waitFor(() => assert.ok(row()));
    await click(row());
    await vi.waitFor(() => assert.ok(host.querySelector('section[aria-label="Preview"]')));
    await exercise({ host, row, button });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
}

const pageText = () => document.body.textContent ?? '';
const menuChoice = (label: string) => [...document.body.querySelectorAll('[role="menuitemradio"]')]
  .find(node => node.textContent?.trim().startsWith(label));

it('keeps a later in-flight edit unsaved when Reload confirms only the first mapping save', async () => {
  const { client } = sheetsStoryServer({ seed: 'few' }), served = { ...client };
  const original = await client.workbookOpen('plain');
  const finish = Promise.withResolvers<void>();
  const open = vi.spyOn(served, 'workbookOpen');
  const save = vi.spyOn(served, 'workbookSave').mockImplementationOnce(async (...request) => {
    await finish.promise;
    await client.workbookSave(...request);
    open.mockRejectedValueOnce(new Error('First readback lost')).mockRejectedValueOnce(new Error('Second readback lost'));
    throw new Error('Save reply lost');
  });
  await withOnboarding(served, async view => {
    const field = (name: string) => view.host.querySelector(`button[aria-label="${name}"]`);
    await vi.waitFor(() => assert.ok(field('Legal name column, Name')));
    await click(field('Legal name column, Name'));
    await click(menuChoice('None'));
    await vi.waitFor(() => assert.equal(save.mock.calls.length, 1));
    await click(field('Employee ID column, Employee ID'));
    await click(menuChoice('Notes'));
    const later = () => field('Employee ID column, Notes');
    assert.ok(later());
    await act(async () => finish.resolve());
    const reload = () => view.button('Reload saved columns');
    await vi.waitFor(() => assert.ok(reload()));
    assert.equal(open.mock.calls.length, 3);
    const committed = await client.workbookOpen('plain');
    assert.deepEqual(committed.workbook.sheets[0].columnBindings?.map(binding => binding.fieldId), ['eid', null, null]);
    assert.deepEqual(save.mock.calls, [['plain', committed.version - 1, committed.workbook]]);
    open.mockResolvedValueOnce({ ...committed, workbook: original.workbook });
    await click(reload());
    assert.ok(reload(), 'A matching revision with different content leaves the draft held');
    assert.equal(save.mock.calls.length, 1);
    await click(reload());
    await vi.waitFor(() => assert.ok(later(), 'The later mapping stays visible as a draft'));
    assert.equal(reload(), undefined);
    assert.match(pageText(), /There are unsaved column changes/u);
    assert.match(pageText(), /Earlier column save confirmed/u);
    assert.doesNotMatch(pageText(), /(?:^|[^a-z])Column save confirmed/u);
    assert.equal(open.mock.calls.length, 5);
    assert.equal(save.mock.calls.length, 1);
    assert.deepEqual(await client.workbookOpen('plain'), committed);
  });
});

it('holds a queued worksheet copy across duplicate activation, Back, reopen and Reload', async () => {
  const { client } = sheetsStoryServer({ seed: 'mixed' }), served = { ...client };
  const initial = await client.workbookOpen('plain');
  const response = Promise.withResolvers<void>();
  const open = vi.spyOn(served, 'workbookOpen');
  const copy = vi.spyOn(served, 'workbookCopyMapping').mockImplementationOnce(async () => {
    await response.promise;
    throw new DashboardClientError({ kind: 'http', status: 500, code: 'WORKBOOK_STORAGE_FAILED', message: 'Receipt unavailable.' });
  });
  const proof = vi.spyOn(served, 'workbookSaveState').mockResolvedValue({
    libraryId: initial.libraryId, createdAt: initial.createdAt, version: initial.version, hasQueuedOperation: true,
  });
  await withOnboarding(served, async view => {
    const button = () => view.button('Use for all 3 worksheets');
    const control = await vi.waitFor(() => {
      const ready = button();
      assert.ok(ready);
      return ready;
    });
    await click(control);
    assert.equal(control.disabled, true);
    await click(control);
    const calls = [[initial.libraryId, initial.version, initial.workbook.sheets[0].id]];
    assert.deepEqual(copy.mock.calls, calls);
    await act(async () => response.resolve());
    const reload = () => view.button('Reload saved columns');
    await vi.waitFor(() => assert.ok(reload()));
    assert.equal(button(), undefined, 'Copy while the previous copy is held');
    await click(view.button('Back'));
    assert.equal(document.activeElement, view.row());
    await click(view.row());
    assert.ok(reload());
    assert.equal(button(), undefined, 'Copy after reopening the held workbook');
    await click(reload());
    assert.deepEqual(proof.mock.calls, [[initial.libraryId]]);
    assert.ok(reload());
    assert.equal(button(), undefined, 'Copy after a Reload that finds a queued operation');
    assert.equal(open.mock.calls.length, 3);
    const completed = await client.workbookCopyMapping(initial.libraryId, initial.version, initial.workbook.sheets[0].id);
    await click(reload());
    await vi.waitFor(() => assert.ok(button()));
    assert.equal(reload(), undefined);
    assert.deepEqual(copy.mock.calls, calls);
    assert.equal(open.mock.calls.length, 4);
    assert.deepEqual(await client.workbookOpen('plain'), completed);
  });
});

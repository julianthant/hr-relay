// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { it, vi } from 'vitest';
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

// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import type { DashboardClient } from '../../../../../src/dashboard/client/index.js';
import { DashboardClientError } from '../../../../../src/dashboard/client/errors.js';
import { DashboardAccessContext } from '../../../../../src/dashboard/state/client-context-model.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import * as writes from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-writes.js';
import { SheetsV2 } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js';
import { sheetsStoryServer } from '../../../../support/fixtures/dashboard/spreadsheets-story-fixtures.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
let root: Root | undefined;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});
const render = (client: DashboardClient, access: 'installed' | 'sample' | 'unavailable' = 'installed') => act(async () => {
  const view = createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(SheetsV2)));
  const page = createElement(DashboardAccessContext.Provider, { value: access }, view);
  root?.render(createElement(DashboardClientProvider, { client, children: page }));
});
const click = (element: Element | null | undefined) => {
  assert.ok(element);
  return act(async () => {
    (element as HTMLElement).click();
  });
};
const button = (text: string) => [...document.body.querySelectorAll('button')].find(node => node.textContent?.trim() === text);

function describeElement(element: Element | null | undefined) {
  const label = element?.getAttribute('aria-label')
    ?? (element?.matches('button, [role="menuitemradio"]') ? element.textContent?.trim() : null);
  return { tag: element?.tagName ?? null, label: label?.slice(0, 80) ?? null, connected: element?.isConnected ?? null };
}

function assertElementIdentity(actual: Element | null | undefined, expected: Element | null | undefined) {
  const exactIdentity = actual === expected;
  assert.equal(exactIdentity, true, JSON.stringify({ actual: describeElement(actual), expected: describeElement(expected), exactIdentity }));
}

const storyRow = () => host.querySelector<HTMLElement>('li[aria-label="Onboarding list.xlsx"]');

async function readyLibrary() {
  await vi.waitFor(() => assert.ok(storyRow()));
}

async function enterRow() {
  await readyLibrary();
  const row = storyRow();
  assert.ok(row);
  row.focus();
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  await act(async () => { row.dispatchEvent(event); });
  assert.equal(event.defaultPrevented, true);
}

async function readyPreview() {
  await vi.waitFor(() => assert.ok(host.querySelector('section[aria-label="Preview"]')));
}

it('consumes workbook-row Enter while leaving a nested button Enter alone', async () => {
  const { client } = sheetsStoryServer();
  await render(client);
  await readyLibrary();
  const pin = storyRow()?.querySelector<HTMLButtonElement>('button[aria-label^="Pin "], button[aria-label^="Unpin "]');
  assert.ok(pin);
  pin.focus();
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
  await act(async () => { pin.dispatchEvent(event); });
  assert.equal(event.defaultPrevented, false);
  assert.equal(document.activeElement === pin, true);
  await enterRow();
  await readyPreview();
  assert.equal(document.activeElement === button('Spreadsheets'), true);
});

it('names the current workbook and guards both keyboard returns while the sample opens', async () => {
  const { client } = sheetsStoryServer();
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof client.workbookOpen>>>();
  await render({ ...client, workbookOpen: () => pending.promise }, 'sample');
  await enterRow();
  const trail = host.querySelector('nav[aria-label="Breadcrumb"]');
  assert.ok(trail);
  assert.equal(trail.querySelector('[aria-current="page"]')?.textContent, 'Onboarding list.xlsx');
  const arrow = trail.querySelector<HTMLButtonElement>('button[aria-label="Back"]');
  const parent = button('Spreadsheets');
  assert.ok(arrow && parent);
  assert.equal(document.activeElement === parent, true);
  assert.equal(trail.querySelector<HTMLButtonElement>('button[aria-label="Forward"]')?.disabled, true);
  for (const control of [parent, arrow]) {
    control.focus();
    const repeat = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true });
    await act(async () => { control.dispatchEvent(repeat); });
    assert.equal(repeat.defaultPrevented, true);
  }
  await click(arrow);
  assert.equal(document.activeElement === storyRow(), true);
});

it('announces a safe open error, focuses Retry and returns to the row after recovery', async () => {
  const { client } = sheetsStoryServer();
  const cause = new DashboardClientError({ kind: 'http', status: 503, message: '/private/synthetic-workbook read failed' });
  const served = { ...client };
  const workbookOpen = vi.spyOn(served, 'workbookOpen').mockRejectedValueOnce(cause);
  await render(served);
  await enterRow();
  await vi.waitFor(() => assert.match(host.querySelector('[role="alert"]')?.textContent ?? '', /Could not open this spreadsheet/u));
  assert.doesNotMatch(host.textContent ?? '', /private|synthetic-workbook/u);
  assert.equal(document.activeElement === button('Retry'), true);
  assert.equal(document.activeElement === button('Spreadsheets'), false);
  await click(button('Retry'));
  await readyPreview();
  assert.equal(workbookOpen.mock.calls.length, 2);
  const back = button('Spreadsheets');
  back?.focus();
  await click(back);
  assert.equal(document.activeElement === storyRow(), true);
  await enterRow();
  const breadcrumb = host.querySelector<HTMLElement>('nav[aria-label="Breadcrumb"] button');
  breadcrumb?.focus();
  await click(breadcrumb);
  assert.equal(document.activeElement === storyRow(), true);
});

it('keeps worksheet selection and reads across access changes without dispatching sample edits', async () => {
  const { client } = sheetsStoryServer();
  const served = { ...client };
  const workbookOpen = vi.spyOn(served, 'workbookOpen');
  const workbookLibraryAction = vi.spyOn(served, 'workbookLibraryAction');
  const workbookImport = vi.spyOn(served, 'workbookImport');
  const workbookCopyMapping = vi.spyOn(served, 'workbookCopyMapping');
  const workbookSave = vi.spyOn(served, 'workbookSave');
  const workbookClone = vi.spyOn(served, 'workbookClone');
  await render(served);
  await enterRow();
  await readyPreview();
  assert.ok(host.querySelector('button[aria-label^="Actions for "]'));
  await click(host.querySelector('button[aria-label="Worksheet"]'));
  const alternate = document.body.querySelectorAll('[role="menu"][aria-label="Worksheets"] [role="menuitemradio"]')[1];
  assert.ok(alternate);
  const alternateName = alternate.querySelector('span.truncate')?.textContent;
  assert.ok(alternateName);
  assert.notEqual(host.querySelector('button[aria-label="Worksheet"]')?.textContent, alternateName);
  await click(alternate);

  const chosen = host.querySelector('button[aria-label="Worksheet"]')?.textContent;
  assert.equal(chosen, alternateName);
  await render(served, 'unavailable');
  assert.equal(host.querySelector('button[aria-label^="Actions for "]') === null, true);
  await render(served, 'sample');
  assert.equal(host.querySelector('button[aria-label="Worksheet"]')?.textContent, chosen);
  assert.ok(host.querySelector('section[aria-label="Preview"]'));
  assert.equal(host.querySelector('button[aria-label*=" column,"]') === null, true);
  assert.equal(button('Use for all 3 worksheets') === undefined, true);
  const preview = host.querySelector('section[aria-label="Preview"]');
  const cell = preview?.querySelector('tbody td:nth-child(2)');
  assert.ok(preview && cell);
  await act(async () => {
    cell.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    window.dispatchEvent(new MouseEvent('mouseup'));
  });
  assert.equal(button('Copy') === undefined, true);
  const copy = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => { preview.dispatchEvent(copy); });
  assert.equal(copy.defaultPrevented, false);
  await click(button('Spreadsheets'));
  assert.equal(host.querySelector('input[type="file"], button[aria-label^="Pin "], button[aria-label^="Unpin "], button[aria-label^="Add a tag"], a[href]') === null, true);
  assert.ok(host.querySelector('input[aria-label="Search spreadsheets"]'));
  assert.ok(host.querySelector('button[aria-label="Filter by tag"]'));
  assert.equal(workbookOpen.mock.calls.length, 1);
  assert.deepEqual([workbookLibraryAction, workbookImport, workbookCopyMapping, workbookSave, workbookClone].map(call => call.mock.calls.length), [0, 0, 0, 0, 0]);
});

const worksheetButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Worksheet"]');
const worksheetRow = (name: string) => [...document.body.querySelectorAll<HTMLElement>('[role="menu"][aria-label="Worksheets"] [role="menuitemradio"]')]
  .find(row => row.querySelector('span.truncate')?.textContent === name);
const worksheetSearch = () => document.body.querySelector<HTMLInputElement>('input[aria-label="Find a worksheet"]');

async function openWorksheets(access: 'installed' | 'sample', query: string) {
  await render(sheetsStoryServer({ seed: 'many' }).client, access);
  await enterRow();
  await readyPreview();
  worksheetButton()?.focus();
  await click(worksheetButton());
  const search = worksheetSearch();
  assert.ok(search);
  await act(async () => {
    search.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, query);
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return search;
}

const pressEscape = (element: Element) => act(async () => {
  element.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
});

it.each(['installed', 'sample'] as const)('moves focus to the worksheet search when the list opens and back when it closes (%s)', async access => {
  await render(sheetsStoryServer({ seed: 'many' }).client, access);
  await enterRow();
  await readyPreview();
  worksheetButton()?.focus();
  await click(worksheetButton());
  await vi.waitFor(() => assertElementIdentity(document.activeElement, worksheetSearch()));
  const search = worksheetSearch();
  assert.ok(search);
  await pressEscape(search);
  await vi.waitFor(() => assert.equal(worksheetSearch() === null, true));
  await vi.waitFor(() => assertElementIdentity(document.activeElement, worksheetButton()));
});

it.each([
  ['installed', '', 'Sheet2'],
  ['installed', '3', 'Sheet3'],
  ['installed', '', 'Sheet1'],
  ['sample', '', 'Sheet2'],
  ['sample', '3', 'Sheet3'],
  ['sample', '', 'Sheet1'],
] as const)('focuses the chosen worksheet after a choice (%s, search "%s", %s)', async (access, query, name) => {
  await openWorksheets(access, query);
  const row = worksheetRow(name);
  assert.ok(row);
  row.focus();
  await click(row);
  await vi.waitFor(() => assert.equal(row.isConnected, false));
  assert.equal(worksheetButton()?.textContent, name);
  assert.equal(worksheetButton()?.getAttribute('aria-expanded'), 'false');
  await vi.waitFor(() => assertElementIdentity(document.activeElement, worksheetButton()));
});

it.each([
  ['installed', 'the search', ''],
  ['installed', 'a filtered row', '3'],
  ['sample', 'the search', ''],
  ['sample', 'a filtered row', '3'],
] as const)('returns focus to the worksheet button after Escape (%s, from %s)', async (access, _from, query) => {
  const search = await openWorksheets(access, query);
  const held = query === '' ? search : worksheetRow('Sheet3');
  assert.ok(held);
  held.focus();
  await pressEscape(held);
  await vi.waitFor(() => assert.equal(held.isConnected, false));
  assert.equal(worksheetButton()?.textContent, 'Sheet1');
  await vi.waitFor(() => assertElementIdentity(document.activeElement, worksheetButton()));
});

it('closes the columns with Escape, changes nothing and returns focus to their button', async () => {
  const served = { ...sheetsStoryServer().client };
  const writes = [
    vi.spyOn(served, 'workbookLibraryAction'),
    vi.spyOn(served, 'workbookImport'),
    vi.spyOn(served, 'workbookCopyMapping'),
    vi.spyOn(served, 'workbookSave'),
    vi.spyOn(served, 'workbookClone'),
  ];
  await render(served, 'sample');
  await enterRow();
  await readyPreview();
  const columns = host.querySelector<HTMLButtonElement>('aside[aria-label="Columns"] h3 button');
  assert.ok(columns);
  const popover = () => document.body.querySelector('[role="dialog"][aria-label="Columns"]');
  const page = host.textContent;
  columns.focus();
  await click(columns);
  assert.equal(columns.getAttribute('aria-expanded'), 'true');
  await vi.waitFor(() => assert.equal(popover()?.contains(document.activeElement), true));
  assert.ok(document.activeElement);
  await pressEscape(document.activeElement);
  await vi.waitFor(() => assert.equal(popover() === null, true));
  await vi.waitFor(() => assertElementIdentity(document.activeElement, columns));
  assert.equal(columns.getAttribute('aria-expanded'), 'false');
  assert.equal(host.textContent, page);
  assert.deepEqual(writes.map(write => write.mock.calls.length), [0, 0, 0, 0, 0]);
});

it.each(['Enter', ' '])('ignores a held key on the worksheet button ("%s")', async key => {
  await openWorksheets('installed', '');
  const press = async (repeat: boolean) => {
    const event = new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true });
    await act(async () => {
      worksheetButton()?.dispatchEvent(event);
    });
    return event.defaultPrevented;
  };
  assert.equal(await press(false), false);
  assert.equal(await press(true), true);
});

it.each([
  ['pointer', true],
  ['keyboard', false],
] as const)('scrolls to the worksheet button after a choice only for keyboard input (%s)', async (input, preventScroll) => {
  await openWorksheets('installed', '');
  document.documentElement.dataset.hubInput = input;
  const focus = vi.spyOn(HTMLElement.prototype, 'focus');
  try {
    await click(worksheetRow('Sheet2'));
    assertElementIdentity(document.activeElement, worksheetButton());
    assert.deepEqual(focus.mock.calls.filter((_, index) => focus.mock.contexts[index] === worksheetButton()), [[{ preventScroll }]]);
  } finally {
    focus.mockRestore();
    delete document.documentElement.dataset.hubInput;
  }
});

it.each(['field', 'search', 'outside'] as const)('keeps focus in the operator’s chosen location on access loss (%s)', async location => {
  const { client } = sheetsStoryServer();
  await render(client);
  await enterRow();
  await readyPreview();
  const field = host.querySelector<HTMLButtonElement>('button[aria-label*=" column,"]');
  const search = host.querySelector<HTMLInputElement>('input[aria-label="Search this sheet"]');
  assert.ok(field && search);
  const outside = document.body.appendChild(document.createElement('button'));
  const focused = { field, search, outside }[location];
  field.focus();
  focused.focus();
  assert.equal(document.activeElement === focused, true);

  await render(client, 'unavailable');
  const preview = host.querySelector<HTMLElement>('[role="region"][aria-label="Worksheet cells"]');
  assert.ok(preview?.classList.contains('ds-focus'));
  assert.equal(preview?.tabIndex, 0);
  assert.equal(field.isConnected, false);
  assert.equal(button('Reload columns') === undefined, true);
  assert.equal(document.activeElement === (location === 'field' ? preview : focused), true);
});

async function failMappingReadback(moveFocusToSearch: boolean) {
  const { client } = sheetsStoryServer({ seed: 'few' });
  const readback = Promise.withResolvers<Awaited<ReturnType<DashboardClient['workbookOpen']>>>();
  const served = { ...client };
  const open = vi.spyOn(served, 'workbookOpen')
    .mockImplementationOnce(id => client.workbookOpen(id))
    .mockReturnValueOnce(readback.promise);
  const save = vi.spyOn(served, 'workbookSave').mockRejectedValueOnce(new Error('Synthetic save reply lost'));
  const menu = () => document.querySelector('[data-slot="dropdown-menu-content"][data-open]');

  await render(served);
  await enterRow();
  const employee = () => host.querySelector('button[aria-label="Employee ID column, Employee ID"]');
  await vi.waitFor(() => assert.ok(employee()));
  await click(employee());
  const options = menu()?.querySelectorAll('[role="menuitemradio"]') ?? [];
  await click([...options].find(option => option.textContent?.trim() === 'None'));
  await vi.waitFor(() => assert.equal(open.mock.calls.length, 2));
  assert.equal(save.mock.calls.length, 1);
  assertElementIdentity(button('Reload columns'), undefined);

  const picker = host.querySelector<HTMLButtonElement>('button[aria-label="Legal name column, Name"]');
  const search = host.querySelector<HTMLInputElement>('input[aria-label="Search this sheet"]');
  assert.ok(picker && search);
  await act(async () => {
    picker.focus();
    picker.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
  });
  const popup = menu();
  assert.ok(popup && !host.contains(popup));
  assert.equal(popup.querySelector('[data-slot="dropdown-menu-label"]')?.textContent, 'Legal name column');
  await vi.waitFor(() => {
    assert.equal(document.activeElement?.getAttribute('role'), 'menuitemradio');
    assert.ok(popup.contains(document.activeElement));
  });
  if (moveFocusToSearch) {
    await act(async () => { search.focus(); });
    assertElementIdentity(document.activeElement, search);
  }

  await act(async () => { readback.reject(new Error('Synthetic readback failure')); });
  const reload = button('Reload columns');
  assert.ok(reload && !reload.disabled);
  assert.equal(picker.isConnected, false);
  assert.equal(popup.isConnected, false);
  assertElementIdentity(document.activeElement, moveFocusToSearch ? search : reload);
  assert.equal(save.mock.calls.length, 1);
}

it('focuses Reload columns when a keyboard mapping menu disappears after readback fails', async () => {
  await failMappingReadback(false);
});

it('keeps focus moved from a keyboard mapping menu to worksheet search when readback fails', async () => {
  await failMappingReadback(true);
});

it('preserves focus the operator moves outside while a workbook failure arrives', async () => {
  const { client } = sheetsStoryServer();
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof client.workbookOpen>>>();
  await render({ ...client, workbookOpen: () => pending.promise });
  await enterRow();
  const outside = document.createElement('button');
  document.body.append(outside);
  outside.focus();
  await act(async () => { pending.reject(new Error('synthetic failure')); });
  await vi.waitFor(() => assert.ok(host.querySelector('[role="alert"]')));
  assertElementIdentity(document.activeElement, outside);
});

it.each([false, true])('focuses Retry on a failed sample pointer open unless Back was chosen manually (%s)', async manualBack => {
  const { client } = sheetsStoryServer();
  const pending = Promise.withResolvers<Awaited<ReturnType<typeof client.workbookOpen>>>();
  await render({ ...client, workbookOpen: () => pending.promise }, 'sample');
  await readyLibrary();
  await click(storyRow());
  const back = button('Spreadsheets');
  assert.ok(back);
  assert.equal(document.activeElement === back, true);
  if (manualBack) {
    back.blur();
    back.focus();
  }
  await act(async () => { pending.reject(new Error('synthetic failure')); });
  await vi.waitFor(() => assert.ok(host.querySelector('[role="alert"]')));
  assert.equal(document.activeElement === (manualBack ? back : button('Retry')), true);
});

it('keeps a sample library readable from the start without sending writes', async () => {
  const { client } = sheetsStoryServer();
  const served = { ...client };
  const workbookOpen = vi.spyOn(served, 'workbookOpen');
  const workbookLibraryAction = vi.spyOn(served, 'workbookLibraryAction');
  const workbookImport = vi.spyOn(served, 'workbookImport');
  const workbookCopyMapping = vi.spyOn(served, 'workbookCopyMapping');
  const workbookSave = vi.spyOn(served, 'workbookSave');
  const workbookClone = vi.spyOn(served, 'workbookClone');
  await render(served, 'sample');
  await readyLibrary();
  assert.doesNotMatch(host.textContent ?? '', /Sample dashboard is read-only/u);
  assert.equal(host.querySelector('input[type="file"], button[aria-label^="Pin "], button[aria-label^="Unpin "], button[aria-label^="Add a tag"], a[href]') === null, true);
  assert.equal(button('Import') === undefined, true);
  const search = host.querySelector<HTMLInputElement>('input[aria-label="Search spreadsheets"]');
  assert.ok(search);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'Onboarding');
    search.dispatchEvent(new Event('input', { bubbles: true }));
  });
  assert.ok(storyRow());
  await enterRow();
  await readyPreview();
  assert.equal(document.activeElement === button('Spreadsheets'), true);
  await click(host.querySelector('button[aria-label="Worksheet"]'));
  const alternate = document.body.querySelectorAll('[role="menu"][aria-label="Worksheets"] [role="menuitemradio"]')[1];
  assert.ok(alternate);
  await click(alternate);
  assert.equal(host.querySelector('button[aria-label*=" column,"]') === null, true);
  const preview = host.querySelector('section[aria-label="Preview"]');
  const cell = preview?.querySelector('tbody td:nth-child(2)');
  assert.ok(preview && cell);
  await act(async () => {
    cell.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
    window.dispatchEvent(new MouseEvent('mouseup'));
  });
  assert.equal(button('Copy') === undefined, true);
  const copy = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => { preview.dispatchEvent(copy); });
  assert.equal(copy.defaultPrevented, false);
  await click(button('Spreadsheets'));
  assert.equal(document.activeElement === storyRow(), true);
  assert.equal(host.querySelector<HTMLInputElement>('input[aria-label="Search spreadsheets"]')?.value, 'Onboarding');
  assert.equal(workbookOpen.mock.calls.length, 1);
  assert.deepEqual([workbookLibraryAction, workbookImport, workbookCopyMapping, workbookSave, workbookClone].map(call => call.mock.calls.length), [0, 0, 0, 0, 0]);
});

it('keeps the tag filter after opening a matching row and returning', async () => {
  const { client } = sheetsStoryServer();
  await render(client);
  await readyLibrary();
  await click(host.querySelector('button[aria-label="Filter by tag"]'));
  await click([...document.body.querySelectorAll('[role="menuitemcheckbox"]')].find(node => node.textContent?.trim() === 'Onboarding'));
  await click(host.querySelector('button[aria-label="Filter by tag"]'));
  await vi.waitFor(() => assert.ok(storyRow()));
  assert.equal(host.querySelector('button[aria-label="Filter by tag"]')?.textContent, 'Onboarding');
  await enterRow();
  await readyPreview();
  await click(button('Spreadsheets'));
  assert.equal(document.activeElement === storyRow(), true);
  assert.ok(host.querySelector('button[aria-label="Filter by tag"]'));
  assert.equal(host.querySelector('li[aria-label="Imported contacts.xlsx"]') === null, true);
});

it.each(['is still pending', 'is retried after a failure'] as const)('requests one file picker from installed Import while the catalog read %s', async state => {
  const { client } = sheetsStoryServer();
  const workbookCatalog = vi.fn(() => client.workbookCatalog());
  if (state === 'is still pending') workbookCatalog.mockReturnValue(new Promise<never>(() => {}));
  else workbookCatalog.mockRejectedValueOnce(new DashboardClientError({ kind: 'http', status: 503, message: 'synthetic catalog failure' }));
  const picker = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => undefined);
  try {
    await render({ ...client, workbookCatalog });
    if (state !== 'is still pending') {
      await vi.waitFor(() => assert.match(host.textContent ?? '', /Could not load spreadsheets/u));
      assert.equal(button('Import') === undefined, true);
      await click(button('Retry'));
      await vi.waitFor(() => assert.ok(host.querySelector('li[data-sheet]')));
    }
    await click(button('Import'));
    await click([...document.body.querySelectorAll('[role="menuitem"]')].find(node => node.textContent?.startsWith('From this computer')));
    assert.equal(picker.mock.calls.length, 1);
  } finally { picker.mockRestore(); }
});

it('keeps the sheet open and reports when Back cannot discard the draft', async () => {
  await render(sheetsStoryServer().client);
  await enterRow();
  await readyPreview();
  const close = vi.spyOn(writes, 'closeDraft').mockResolvedValue(false);
  try {
    await click(button('Spreadsheets'));
    await click(button('Discard edits'));
    await vi.waitFor(() => assert.match(document.body.textContent ?? '', /Could not close the spreadsheet/u));
    assert.deepEqual(close.mock.calls.map(call => call[2]), [false, true]);
    assert.ok(host.querySelector('section[aria-label="Preview"]'));
  } finally {
    close.mockRestore();
  }
});

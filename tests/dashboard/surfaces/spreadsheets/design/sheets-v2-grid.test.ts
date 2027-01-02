// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ToastProvider } from '../../../../../src/dashboard/ds/ui.js';
import { MappingGrid } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-grid.js';

it.each(['row order', 'row removal', 'column order', 'column removal', 'middle filtered row'])('clears a selected range when its %s changes', async change => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const headers = ['Name', 'Code'];
  const rows = [['Match A', 'A'], ['Hidden', 'H'], ['Match B', 'B'], ['Match C', 'C']];
  const render = (labels: string[], cells: string[][]) => act(async () => root.render(createElement(ToastProvider, null, createElement(MappingGrid, {
    fields: [], mapping: {}, onMap: vi.fn(),
    dataset: { headers: labels, rows: cells.map(row => ({ cells: row.map(value => ({ value })) })) },
  }))));
  const selected = () => [...host.querySelectorAll('[data-selected="true"]')].map(cell => cell.textContent);
  vi.stubGlobal('ClipboardItem', class {});
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write: () => new Promise(() => {}) } });
  const copy = () => {
    const shortcut = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true });
    host.querySelector('tbody td')?.dispatchEvent(shortcut);
    return shortcut.defaultPrevented ? shortcut : undefined;
  };
  const cellAt = (row: number, column: number) => host.querySelector(`tbody tr:nth-child(${row}) td:nth-child(${column + 1})`);
  try {
    await render(headers, rows);
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search this sheet"]');
    assert.ok(search);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'Match');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => cellAt(1, 1)?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    await act(async () => cellAt(3, 2)?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, shiftKey: true })));
    await render(headers, rows);
    expect(selected()).toEqual(['Match A', 'A', 'Match B', 'B', 'Match C', 'C']);
    expect([...host.querySelectorAll('button')].map(button => button.textContent?.trim())).not.toContain('Copy');
    expect(copy()).toBeDefined();

    if (change === 'row order') await render(headers, [rows[3], rows[1], rows[2], rows[0]]);
    if (change === 'row removal') await render(headers, rows.slice(0, -1));
    if (change === 'column order') await render([...headers].reverse(), rows.map(row => [...row].reverse()));
    if (change === 'column removal') await render(headers.slice(0, 1), rows.map(row => row.slice(0, 1)));
    if (change === 'middle filtered row') await render(headers, [rows[0], rows[1], ['Match replacement', 'B'], rows[3]]);
    const first = cellAt(1, 1), second = cellAt(2, 1);
    assert.ok(first && second);
    expect.soft(selected()).toEqual([]);
    expect.soft(copy()).toBeUndefined();
    const shortcut = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true });
    await act(async () => first.dispatchEvent(shortcut));
    expect.soft(shortcut.defaultPrevented).toBe(false);
    await act(async () => second.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
    expect.soft(selected()).toEqual([]);
    await act(async () => second.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, shiftKey: true })));
    expect(selected()).toEqual([second.textContent]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
    vi.unstubAllGlobals();
  }
});

it('copies the selected filtered cells and clears their selection when the search is cleared', async () => {
  const write = vi.fn(async (_items: { formats: Record<string, Blob> }[]) => {});
  vi.stubGlobal('ClipboardItem', class {
    constructor(readonly formats: Record<string, Blob>) {}
  });
  const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ToastProvider, null, createElement(MappingGrid, {
      fields: [], mapping: {}, onMap: vi.fn(),
      dataset: {
        headers: ['Name', 'Code', 'Notes'],
        rows: [
          { cells: [{ value: 'Oak' }, { value: 'O-1' }, { value: 'Other row' }] },
          { cells: [{ value: 'Maple' }, { value: 'M-2' }, { value: 'Unselected cell' }] },
        ],
      },
    }))));

    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search this sheet"]');
    assert.ok(search);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'Maple');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect([...host.querySelectorAll('tbody tr')].map(row => row.textContent)).toEqual(['2MapleM-2Unselected cell']);

    const [maple, code] = host.querySelectorAll('tbody td:not(:first-child)');
    assert.ok(maple && code);
    await act(async () => maple.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    await act(async () => {
      code.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, shiftKey: true }));
      window.dispatchEvent(new MouseEvent('mouseup'));
    });
    expect([...host.querySelectorAll('button')].map(button => button.textContent?.trim())).not.toContain('Copy');
    const system = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('Win32');
    try {
      const altGr = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
      await act(async () => maple.dispatchEvent(altGr));
      expect(altGr.defaultPrevented).toBe(false);
      expect(write).not.toHaveBeenCalled();
    } finally {
      system.mockRestore();
    }
    await act(async () => {
      maple.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }));
    });

    expect(write).toHaveBeenCalledTimes(1);
    const item = write.mock.calls[0]?.[0][0];
    assert.ok(item);
    expect(await item.formats['text/plain'].text()).toBe('Maple\tM-2');
    expect(await item.formats['text/html'].text()).toBe('<table><tr><td style="">Maple</td><td style="">M-2</td></tr></table>');

    await act(async () => {
      search.focus();
      search.select();
    });
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      const shortcut = new KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true, ...modifier });
      await act(async () => search.dispatchEvent(shortcut));
      expect.soft(shortcut.defaultPrevented).toBe(false);
    }
    expect.soft(write).toHaveBeenCalledTimes(1);
    write.mockClear();

    const clear = host.querySelector<HTMLButtonElement>('button[aria-label="Clear search"]');
    assert.ok(clear);
    await act(async () => clear.click());
    expect([...host.querySelectorAll('tbody tr')].map(row => row.textContent)).toEqual(['1OakO-1Other row', '2MapleM-2Unselected cell']);
    expect([...host.querySelectorAll('button')].map(button => button.textContent?.trim())).not.toContain('Copy');
    expect.soft(host.querySelector('[data-selected="true"]')).toBeNull();

    const firstCell = host.querySelector('tbody td:nth-child(2)');
    assert.ok(firstCell);
    await act(async () => {
      firstCell.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(write).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
    else Reflect.deleteProperty(navigator, 'clipboard');
    vi.unstubAllGlobals();
  }
});

type SelectedCells = { press: (init: KeyboardEventInit) => Promise<boolean> };
type GridNotice = ComponentProps<typeof MappingGrid>['notice'];

async function withSelectedCells(browser: { clipboard: unknown; ClipboardItem: unknown }, check: (cells: SelectedCells) => Promise<void>, notice?: GridNotice) {
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: browser.clipboard });
  vi.stubGlobal('ClipboardItem', browser.ClipboardItem);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const dataset = { headers: ['Name', 'Code'], rows: [{ cells: [{ value: 'Maple' }, { value: 'M-2' }] }] };
  const press = async (init: KeyboardEventInit) => {
    const shortcut = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
    await act(async () => document.activeElement?.dispatchEvent(shortcut));
    return shortcut.defaultPrevented;
  };
  try {
    await act(async () => root.render(createElement(ToastProvider, null, createElement(MappingGrid, { fields: [], mapping: {}, onMap: vi.fn(), dataset, notice }))));
    const [name, code] = host.querySelectorAll('tbody td:not(:first-child)');
    assert.ok(name && code);
    await act(async () => name.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    await act(async () => code.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, shiftKey: true })));
    await act(async () => window.dispatchEvent(new MouseEvent('mouseup')));
    await check({ press });
    expect([...host.querySelectorAll('[data-selected="true"]')].map(cell => cell.textContent)).toEqual(['Maple', 'M-2']);
    expect(host.querySelector('section[aria-label="Preview"] > [aria-live="polite"]')?.textContent).toBe('A1 to B1 selected');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Worksheet cells');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    if (original) Object.defineProperty(navigator, 'clipboard', original);
    else Reflect.deleteProperty(navigator, 'clipboard');
    vi.unstubAllGlobals();
  }
}

it.each([['Ctrl', { ctrlKey: true }], ['Command', { metaKey: true }]] as const)('copies the selected cells with %s+C while Caps Lock is on', async (_name, modifier) => {
  const write = vi.fn(async () => {});
  await withSelectedCells({ clipboard: { write }, ClipboardItem: class {} }, async ({ press }) => {
    expect(await press({ key: 'C', ...modifier })).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-slot="toast"][role="status"]')?.textContent).toBe('Copied 2 cells');
  });
});

it.each([['Ctrl', { ctrlKey: true }], ['Command', { metaKey: true }]] as const)('leaves %s+Shift+C to the browser with Caps Lock on or off', async (_name, modifier) => {
  const write = vi.fn(async () => {});
  await withSelectedCells({ clipboard: { write }, ClipboardItem: class {} }, async ({ press }) => {
    const prevented = [
      await press({ key: 'C', shiftKey: true, ...modifier }),
      await press({ key: 'c', shiftKey: true, ...modifier }),
    ];
    expect(prevented).toEqual([false, false]);
    expect(write).not.toHaveBeenCalled();
  });
});

async function expectCopyOnlyFromGrid({ press, write, grid, modifier }: SelectedCells & {
  write: () => Promise<void>; grid: HTMLElement; modifier: KeyboardEventInit;
}) {
  expect(await press({ key: 'c', ...modifier })).toBe(false);
  expect(write).not.toHaveBeenCalled();
  expect(document.querySelector('[data-slot="toast"]')).toBeNull();

  await act(async () => grid.focus());
  expect(await press({ key: 'c', ...modifier })).toBe(true);
  expect(write).toHaveBeenCalledTimes(1);
  expect(document.querySelector('[data-slot="toast"][role="status"]')?.textContent).toBe('Copied 2 cells');
}

it.each([['Ctrl', { ctrlKey: true }], ['Command', { metaKey: true }]] as const)('leaves %s+C in the open read-only Columns to the browser and still copies the selected cells from the grid', async (_name, modifier) => {
  const write = vi.fn(async () => {});
  const reason = 'This spreadsheet contains formulas or formatting Relay cannot edit. To change columns, import this worksheet as a CSV file.';
  await withSelectedCells({ clipboard: { write }, ClipboardItem: class {} }, async ({ press }) => {
    const preview = document.querySelector('section[aria-label="Preview"]');
    const grid = preview?.querySelector<HTMLElement>('[aria-label="Worksheet cells"]');
    const columns = preview?.querySelector<HTMLButtonElement>('aside[aria-label="Columns"] h3 button');
    assert.ok(preview && grid && columns);
    await act(async () => columns.click());
    const popup = document.querySelector('[role="dialog"][aria-label="Columns"]');
    const text = popup?.querySelector('p');
    assert.ok(popup && text);
    expect(preview.contains(popup)).toBe(false);
    expect(popup.contains(document.activeElement)).toBe(true);
    window.getSelection()?.selectAllChildren(text);
    expect(window.getSelection()?.toString()).toBe(reason);

    await expectCopyOnlyFromGrid({ press, write, grid, modifier });
  }, { readOnly: true, reason });
});

it.each([['Ctrl', { ctrlKey: true }], ['Command', { metaKey: true }]] as const)('leaves %s+C on text selected in the editable Columns to the browser and still copies the selected cells from the grid', async (_name, modifier) => {
  const write = vi.fn(async () => {});
  await withSelectedCells({ clipboard: { write }, ClipboardItem: class {} }, async ({ press }) => {
    const preview = document.querySelector('section[aria-label="Preview"]');
    const grid = preview?.querySelector<HTMLElement>('[aria-label="Worksheet cells"]');
    const heading = preview?.querySelector<HTMLElement>('aside[aria-label="Columns"] h3');
    assert.ok(grid && heading);
    await act(async () => heading.focus());
    expect(document.activeElement === heading).toBe(true);
    window.getSelection()?.selectAllChildren(heading);
    expect(window.getSelection()?.toString()).toBe('Columns');

    await expectCopyOnlyFromGrid({ press, write, grid, modifier });
  });
});

it.each([
  ['the browser refuses the write', { clipboard: { write: () => Promise.reject(new Error('denied')) }, ClipboardItem: class {} }],
  ['the browser has no clipboard', { clipboard: undefined, ClipboardItem: class {} }],
  ['the browser has no ClipboardItem', { clipboard: { write: async () => {} }, ClipboardItem: undefined }],
])('says that the cells could not be copied and keeps them selected when %s', async (_reason, browser) => {
  await withSelectedCells(browser, async ({ press }) => {
    expect(await press({ key: 'c', ctrlKey: true })).toBe(true);
    expect([...document.querySelectorAll('[data-slot="toast"]')].map(toast => [toast.getAttribute('role'), toast.textContent])).toEqual([['alert', 'Could not copy the cells']]);
  });
});

it('says that a sheet has no rows yet, and that no rows match only after a search', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ToastProvider, null, createElement(MappingGrid, {
      fields: [], mapping: {}, onMap: vi.fn(), dataset: { headers: ['Name'], rows: [] },
    }))));
    expect(host.querySelector('[aria-label="Worksheet cells"]')?.textContent).toBe('No rows yet');
    expect(host.querySelector('table')).toBeNull();
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search this sheet"]');
    assert.ok(search);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'Match');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(host.querySelector('[aria-label="Worksheet cells"]')?.textContent).toBe('No rows match');
    expect(host.querySelector('table')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([[true, 'Saving'], [false, '0 of 1']] as const)('shows the save in place of the column count while saving is %s', async (saving, shown) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ToastProvider, null, createElement(MappingGrid, {
      fields: [{ key: 'eid', label: 'Employee ID' }], mapping: { eid: null }, onMap: vi.fn(), draft: saving ? { saving: {} } : {}, dataset: { headers: ['Name'], rows: [] },
    }))));
    expect(host.querySelector('aside[aria-label="Columns"] h3')?.nextElementSibling?.textContent).toBe(shown);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

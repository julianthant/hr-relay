// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, Profiler } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ToastProvider } from '../../../../../src/dashboard/ds/ui.js';
import { datasetOf } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-dataset-model.js';
import { MappingGrid } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-grid.js';
import { newEditableWorkbook } from '../../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js';
import type { EditableSheet, SheetCell } from '../../../../../src/rules/spreadsheets/workbook-io.js';

const WIDTH = 30;
let host: HTMLDivElement, root: Root;
const read = new Set<string>(), rendered = vi.fn();

function countedCell(row: number, column: number): SheetCell {
  const value = column === 1 ? row : `R${String(row)}C${String(column)}`;
  return {
    ...column === 0 ? { background: '#ffeeaa' } : {},
    get value() {
      read.add(`${String(row)}:${String(column)}`);
      return value;
    },
  };
}

function tallSheet(height: number): EditableSheet {
  const [base] = newEditableWorkbook().sheets;
  const header = { ...base.rows[0], id: 'header', cells: Array.from({ length: WIDTH }, (_, column) => ({ value: `Column ${String(column)}` })) };
  const rows = Array.from({ length: height }, (_, row) => ({
    id: `row-${String(row)}`, cells: Array.from({ length: row === 2 ? 2 : WIDTH }, (_unused, column) => countedCell(row, column)),
  }));
  return { ...base, headerRow: 1, width: WIDTH, rows: [header, ...rows] };
}

const show = (height: number) => act(async () => {
  const dataset = datasetOf(tallSheet(height));
  const grid = createElement(MappingGrid, { fields: [], mapping: {}, onMap: vi.fn(), dataset });
  root.render(createElement(ToastProvider, null, createElement(Profiler, { id: 'grid', onRender: rendered }, grid)));
});

const viewport = () => {
  const box = host.querySelector<HTMLElement>('[aria-label="Worksheet cells"]');
  assert.ok(box);
  return box;
};

const scrollTo = (top: number) => act(async () => {
  viewport().scrollTop = top;
  viewport().dispatchEvent(new Event('scroll'));
});

const search = (query: string) => act(async () => {
  const input = host.querySelector<HTMLInputElement>('input[aria-label="Search this sheet"]');
  assert.ok(input);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, query);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});

const cellAt = (row: number, column: number) => {
  const cell = host.querySelector(`tr[aria-rowindex="${String(row + 2)}"] td[aria-colindex="${String(column + 2)}"]`);
  assert.ok(cell);
  return cell;
};

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  read.clear();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  Reflect.deleteProperty(navigator, 'clipboard');
  vi.unstubAllGlobals();
});

it('reads only the cells of the visible part, whatever the height of the sheet', async () => {
  await show(100);
  const short = read.size;
  read.clear();
  await show(2_000);
  expect(read.size).toBe(short);
  expect(read.size).toBeLessThan(100 * WIDTH);
  expect(read.has('1999:0')).toBe(false);
});

it('renders nothing while a scroll stays inside the same row', async () => {
  await show(2_000);
  rendered.mockClear();
  await scrollTo(9);
  await scrollTo(27);
  expect(rendered).not.toHaveBeenCalled();
  await scrollTo(28 * 500 + 9);
  expect(cellAt(500, 0).textContent).toBe('R500C0');
});

it('keeps fill, number alignment and missing cells of the visible part', async () => {
  await show(2_000);
  expect(cellAt(1, 0).getAttribute('data-fill')).toBe('');
  expect(cellAt(1, 1).className).toContain('text-right');
  expect(cellAt(1, 3).className).not.toContain('text-right');
  expect([cellAt(2, 1).textContent, cellAt(2, 3).textContent]).toEqual(['2', '']);
});

it('finds a row far outside the visible part and copies its whole selection', async () => {
  const write = vi.fn(async (_items: { formats: Record<string, Blob> }[]) => {});
  vi.stubGlobal('ClipboardItem', class {
    constructor(readonly formats: Record<string, Blob>) {}
  });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
  await show(2_000);
  await search('r1999c29');
  expect([...host.querySelectorAll('tbody tr:not([aria-hidden])')].map(row => row.firstElementChild?.textContent)).toEqual(['2000']);
  await act(async () => cellAt(0, 0).dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
  await act(async () => cellAt(0, 2).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, shiftKey: true })));
  await act(async () => cellAt(0, 0).dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true })));
  const formats = write.mock.calls[0]?.[0][0].formats;
  assert.ok(formats);
  expect(await formats['text/plain'].text()).toBe('R1999C0\t1999\tR1999C2');
  expect(await formats['text/html'].text()).toBe('<table><tr><td style="background:#ffeeaa;">R1999C0</td><td style="text-align:right;">1999</td><td style="">R1999C2</td></tr></table>');
});

it('copies the cells selected with the arrow keys', async () => {
  const write = vi.fn(async (_items: { formats: Record<string, Blob> }[]) => {});
  vi.stubGlobal('ClipboardItem', class {
    constructor(readonly formats: Record<string, Blob>) {}
  });
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
  await show(100);
  const press = async (init: KeyboardEventInit) => {
    const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true });
    await act(async () => document.activeElement?.dispatchEvent(event));
    expect(event.defaultPrevented).toBe(true);
  };
  await act(async () => viewport().focus());
  await press({ key: 'ArrowDown' });
  await press({ key: 'ArrowRight', shiftKey: true });
  await press({ key: 'ArrowDown', shiftKey: true });
  expect(document.activeElement === cellAt(1, 1)).toBe(true);
  expect(write).not.toHaveBeenCalled();
  await press({ key: 'c', ctrlKey: true });
  expect(write).toHaveBeenCalledTimes(1);
  const [items] = write.mock.calls[0];
  expect(items).toHaveLength(1);
  const { formats } = items[0];
  expect(await formats['text/plain'].text()).toBe('R0C0\t0\nR1C0\t1');
  expect(await formats['text/html'].text()).toBe('<table><tr><td style="background:#ffeeaa;">R0C0</td><td style="text-align:right;">0</td></tr>'
    + '<tr><td style="background:#ffeeaa;">R1C0</td><td style="text-align:right;">1</td></tr></table>');
});

it('selects and extends cells with arrows without starting a pointer drag', async () => {
  await show(100);
  const box = viewport();
  const press = (key: string, shiftKey = false, target = document.activeElement) => act(async () => {
    const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true });
    target?.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
  });
  await press('ArrowDown', false, box);
  assert.equal(cellAt(0, 0).hasAttribute('title'), false);
  assert.equal(cellAt(0, 0).getAttribute('data-selected'), 'true');
  assert.ok(document.activeElement === cellAt(0, 0));
  assert.equal(box.tabIndex, -1);
  await press('ArrowRight', true);
  box.scrollLeft = 3200;
  await scrollTo(1960);
  assert.ok(host.querySelector('[data-selected]') === null);
  assert.ok(document.activeElement === box);
  assert.equal(box.tabIndex, 0);
  assert.equal(box.scrollTop, 1960);
  assert.equal(box.scrollLeft, 3200);
  await press('ArrowDown', true);
  assert.ok(document.activeElement === cellAt(1, 1));
  assert.equal(box.scrollLeft, 0);
  assert.equal(box.scrollTop, 0);
  assert.equal(box.closest('[aria-label="Preview"]')?.querySelector('[aria-live="polite"]')?.textContent, 'A1 to B2 selected');
  await act(async () => cellAt(3, 3).dispatchEvent(new MouseEvent('mouseover', { bubbles: true })));
  assert.equal(host.querySelectorAll('td[data-selected]').length, 4);
  await press('ArrowUp', true);
  assert.equal(host.querySelectorAll('td[data-selected]').length, 2);
  await press('ArrowLeft');
  assert.equal(host.querySelectorAll('td[data-selected]').length, 1);
  assert.equal(cellAt(0, 0).getAttribute('data-selected'), 'true');
  await press('Escape');
  assert.ok(document.activeElement === box);
  assert.equal(box.tabIndex, 0);
  assert.ok(host.querySelector('[data-selected]') === null);
  assert.ok(![...host.querySelectorAll('button')].some(button => button.textContent === 'Copy'));
});

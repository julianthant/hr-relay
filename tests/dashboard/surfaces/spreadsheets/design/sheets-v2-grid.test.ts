// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ToastProvider } from '../../../../../src/dashboard/ds/ui.js';
import { MappingGrid } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-grid.js';

function readText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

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
          [{ text: 'Oak' }, { text: 'O-1' }, { text: 'Other row' }],
          [{ text: 'Maple' }, { text: 'M-2' }, { text: 'Unselected cell' }],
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
    const copy = [...host.querySelectorAll('button')].find(button => button.textContent?.trim() === 'Copy');
    assert.ok(copy);
    await act(async () => {
      maple.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, bubbles: true, cancelable: true }));
    });

    expect(write).toHaveBeenCalledTimes(1);
    const item = write.mock.calls[0]?.[0][0];
    assert.ok(item);
    expect(await readText(item.formats['text/plain'])).toBe('Maple\tM-2');
    expect(await readText(item.formats['text/html'])).toBe('<table><tr><td style="">Maple</td><td style="">M-2</td></tr></table>');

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
    expect.soft(copy.isConnected).toBe(false);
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

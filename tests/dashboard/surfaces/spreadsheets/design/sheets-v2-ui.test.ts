// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { SheetDialog } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-dialogs.js';
import type { Sheet } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-model.js';
import { TagsFit, V2Button, WorksheetPicker } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-ui.js';

const sheet: Sheet = {
  id: 'planning', name: 'Planning.xlsx', pinned: false, sharePoint: null, version: 1,
  updatedAt: '2026-11-01T00:00:00Z', workflow: 'Onboarding', tags: ['Autumn', 'Review'],
};

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const render = (...children: ReactNode[]) =>
  act(async () => root.render(createElement(TooltipProvider, { delayDuration: 0, children: null }, ...children)));

it('renders the spreadsheet button variants and reserves primary for Rename in its dialog', async () => {
  const rename = vi.fn(async (_name: string) => undefined);
  await render(
    createElement(V2Button, { look: 'soft' }, 'Soft'),
    createElement(V2Button, { look: 'line' }, 'Line'),
    createElement(V2Button, { look: 'plain' }, 'Plain'),
  );
  assert.deepEqual([...host.querySelectorAll('button')].map(button => button.dataset.variant),
    ['secondary', 'outline', 'ghost']);

  await render(createElement(SheetDialog, {
    kind: 'rename', sheet, onClose: vi.fn(),
    actions: { rename, clone: vi.fn(), link: vi.fn(), remove: vi.fn() },
  }));
  const dialog = document.body.querySelector('[role="dialog"]');
  assert.ok(dialog);
  const cancel = [...dialog.querySelectorAll('button')].find(button => button.textContent === 'Cancel');
  assert.equal(cancel?.dataset.variant, 'secondary');
  const primary = dialog.querySelectorAll<HTMLButtonElement>('button[data-variant="primary"]');
  assert.deepEqual([...primary].map(button => button.textContent), ['Rename']);
  await act(async () => primary[0]?.click());
  assert.deepEqual(rename.mock.calls, [['Planning.xlsx']]);
});

it('fits tags before overflow, lists every tag in the tooltip and keeps the following control last', async () => {
  vi.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(120);
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (this: HTMLElement) {
    return /^(?:\+\d+|Add tag)$/u.test(this.textContent ?? '') ? 24 : 36;
  });
  await render(createElement(TagsFit, {
    sheet, after: createElement('button', { type: 'button' }, 'Add tag'),
  }));

  const box = host.firstElementChild;
  assert.ok(box);
  const shown = [...box.children].filter(child => child.getAttribute('aria-hidden') !== 'true');
  assert.deepEqual(shown.map(child => child.textContent), ['Onboarding', '+2', 'Add tag']);
  assert.equal(shown.at(-1)?.querySelector('button')?.textContent, 'Add tag');
  const overflow = box.querySelector<HTMLElement>('[role="img"]');
  assert.ok(overflow);
  await act(async () => overflow.focus());
  const tooltip = document.getElementById(overflow.getAttribute('aria-describedby') ?? '');
  assert.equal(tooltip?.getAttribute('role'), 'tooltip');
  assert.equal(tooltip?.textContent, 'OnboardingAutumnReview');
});

it.each([
  [7, false],
  [8, true],
])('shows %i worksheets with their counts and the chosen one checked, with a find field: %s', async (count, find) => {
  const items = Array.from({ length: count }, (_, index) => ({ name: `Sheet${index + 1}`, matched: index }));
  await render(createElement(WorksheetPicker, { items, current: 'Sheet2', onSelect: vi.fn(), total: 9 }));
  await act(async () => host.querySelector<HTMLElement>('button[aria-label="Worksheet"]')?.click());
  const rows = [...document.body.querySelectorAll('[role="menu"][aria-label="Worksheets"] [role="menuitemradio"]')];
  assert.deepEqual(rows.map(row => row.textContent), items.map(item => `${item.name}${item.matched} of 9`));
  assert.deepEqual(rows.filter(row => row.getAttribute('aria-checked') === 'true').map(row => row.textContent), ['Sheet21 of 9']);
  assert.equal(document.body.querySelector('input[aria-label="Find a worksheet"]') !== null, find);
});

it('moves from the first worksheet to the last with Arrow up when there is no find field', async () => {
  const items = ['Sheet1', 'Sheet2', 'Sheet3'].map(name => ({ name, matched: 1 }));
  await render(createElement(WorksheetPicker, { items, current: 'Sheet1', onSelect: vi.fn(), total: 1 }));
  await act(async () => host.querySelector<HTMLElement>('button[aria-label="Worksheet"]')?.click());
  const rows = [...document.body.querySelectorAll<HTMLElement>('[role="menu"][aria-label="Worksheets"] [role="menuitemradio"]')];
  assert.equal(rows.length, 3);
  await act(async () => rows[0].focus());
  await act(async () => rows[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true })));
  await vi.waitFor(() => assert.equal(document.activeElement?.textContent, 'Sheet31 of 1'));
});

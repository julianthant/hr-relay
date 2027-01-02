// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { ERROR_CATALOG } from '../../../../../src/models/failures/error-catalog.js';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { WorkbookLibraryEntrySchema } from '../../../../../src/models/dashboard/workbook-library.js';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { addTag, sheetOf, tagsOf } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2-model.js';

const wiring = vi.hoisted(() => ({ changeLibrary: undefined as unknown as ReturnType<typeof vi.fn>, catalog: [] as unknown[], adapter: {} }));
const make = (libraryId: string, name: string, state: { pinned: boolean; tags: string[]; origin?: unknown }) => WorkbookLibraryEntrySchema.parse({ libraryId, version: 1, name, updatedAt: '2026-11-01T00:00:00Z', rowCount: 1,
  worksheets: [{ id: 'people', name: 'People' }], metadata: { typeId: 't', sharePoint: null },
  type: { id: 't', name: 'Roster', keyFieldId: 'email', fields: ['email'], defaultWorkbookId: 'roster' },
  state: { libraryId, revision: 1, removed: false, origin: state.origin ?? { kind: 'local' }, pinned: state.pinned, tags: state.tags } });
vi.mock('../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js', () => ({
  useSpreadsheetWiringAdapter: () => ({ adapter: wiring.adapter, catalog: wiring.catalog, compatibility: undefined, catalogLoading: false,
    catalogError: undefined, openError: undefined, draft: undefined, pendingLibraries: [] }),
}));
const { SheetsV2 } = await import('../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js');

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
let root: Root | undefined;
let host: HTMLElement;
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  wiring.changeLibrary = vi.fn(async () => ({ state: 'confirmed' }));
  wiring.catalog = [make('roster', 'Roster.xlsx', { pinned: true, tags: ['Fall'] }), make('keys', 'Keys.xlsx', { pinned: false, tags: [] })];
  const authority = {};
  wiring.adapter = {
    readAuthority: () => authority,
    get changeLibrary() { return wiring.changeLibrary; },
    snapshot: () => ({ catalog: wiring.catalog, pendingLibraries: [] }),
  };
  host = document.createElement('div'); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; host.remove(); document.body.innerHTML = ''; vi.unstubAllGlobals(); });
const render = () => act(async () => root?.render(createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(SheetsV2)))));
const click = (element: Element | null | undefined) => { assert.ok(element); return act(async () => { (element as HTMLElement).click(); }); };
const byText = (selector: string, text: string) => [...document.body.querySelectorAll(selector)].find(node => node.textContent?.trim() === text);
const openMenu = (sheet: string) => click(host.querySelector(`button[aria-label="Actions for ${sheet}"]`));
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value); input.dispatchEvent(new Event('input', { bubbles: true }));
});

it('adds only valid, trimmed, case-insensitively unique tags', () => {
  assert.deepEqual(addTag(['Fall'], '  HR '), ['Fall', 'HR']);
  assert.equal(addTag(['Fall'], 'fall'), undefined);
  assert.equal(addTag(['Fall'], '   '), undefined);
  assert.equal(addTag([], 'x'.repeat(41)), undefined);
  assert.equal(addTag(Array.from({ length: 20 }, (_, index) => `t${index}`), 'more'), undefined);
});

it('lists the workflow tag before the operator tags', () => {
  const sheet = sheetOf(make('run', 'Run.xlsx', { pinned: false, tags: ['Fall'], origin: { kind: 'workflow', workflowLabel: 'Separations', workflowId: 'separations', runId: '11111111-1111-4111-8111-111111111111', partitionDay: '2026-11-01', rowCount: 1, rowSubject: 'person' } }));
  assert.deepEqual(tagsOf(sheet), ['Separations', 'Fall']);
});

it('shows pinned spreadsheets in a Pinned group first, with their tags', async () => {
  await render();
  const lists = [...host.querySelectorAll('ul[aria-label]')].map(list => list.getAttribute('aria-label'));
  assert.deepEqual(lists, ['Pinned', 'Spreadsheets']);
  assert.deepEqual([...host.querySelectorAll('h2')].map(heading => heading.textContent), ['Pinned', 'Other spreadsheets']);
  assert.ok(host.querySelector('ul[aria-label="Pinned"] li[aria-label="Roster.xlsx"]'));
  assert.ok(host.querySelector('ul[aria-label="Spreadsheets"] li[aria-label="Keys.xlsx"]'));
  assert.match(host.querySelector('li[aria-label="Roster.xlsx"]')?.textContent ?? '', /Fall/u);
});

it('pins and unpins with the row pin, filled while pinned', async () => {
  await render();
  const pin = host.querySelector('button[aria-label="Pin Keys.xlsx"]'), unpin = host.querySelector('button[aria-label="Unpin Roster.xlsx"]');
  assert.equal(pin?.getAttribute('aria-pressed'), 'false'); assert.equal(unpin?.getAttribute('aria-pressed'), 'true');
  await click(pin);
  assert.deepEqual(wiring.changeLibrary.mock.calls.at(-1)?.[1], { kind: 'pin' });
  await click(unpin);
  assert.deepEqual(wiring.changeLibrary.mock.calls.at(-1)?.[1], { kind: 'unpin' });
  await openMenu('Keys.xlsx');
  assert.ok(!byText('[role="menuitem"]', 'Download') && !byText('[role="menuitem"]', 'Edit tags'));
  await click(byText('[role="menuitem"]', 'Pin'));
  assert.deepEqual(wiring.changeLibrary.mock.calls.at(-1)?.[1], { kind: 'pin' });
});

it('adds a tag from the library\'s tags with the row +', async () => {
  await render();
  await click(host.querySelector('button[aria-label="Add a tag to Keys.xlsx"]'));
  await click(byText('[role="menuitemcheckbox"]', 'Fall'));
  assert.deepEqual(wiring.changeLibrary.mock.calls.at(-1)?.[1], { kind: 'set-tags', tags: ['Fall'] });
});

it('creates a typed tag and unchecks one from the row +', async () => {
  await render();
  await click(host.querySelector('button[aria-label="Add a tag to Roster.xlsx"]'));
  const input = document.body.querySelector<HTMLInputElement>('input[aria-label="Find or create a tag"]'); assert.ok(input);
  await type(input, 'HR');
  await click(byText('[role="menuitem"]', 'Create “HR”'));
  assert.deepEqual(wiring.changeLibrary.mock.calls.at(-1)?.[1], { kind: 'set-tags', tags: ['Fall', 'HR'] });
  await type(input, '');
  await click(byText('[role="menuitemcheckbox"]', 'Fall'));
  assert.deepEqual(wiring.changeLibrary.mock.calls.at(-1)?.[1], { kind: 'set-tags', tags: [] });
});

it('offers the operator tags in the tag filter', async () => {
  await render();
  await click(host.querySelector('button[aria-label="Filter by tag"]'));
  assert.ok(byText('[role="menuitemcheckbox"]', 'Fall'));
});

it('keeps the tag filter and clears a selection whose only tag was removed', async () => {
  await render();
  await click(host.querySelector('button[aria-label="Filter by tag"]'));
  await click(byText('[role="menuitemcheckbox"]', 'Fall'));
  assert.equal(host.querySelector('button[aria-label="Filter by tag"]')?.textContent, 'Fall');
  assert.ok(!host.querySelector('li[aria-label="Keys.xlsx"]'));
  wiring.catalog = [make('roster', 'Roster.xlsx', { pinned: true, tags: [] }), make('keys', 'Keys.xlsx', { pinned: false, tags: [] })];
  await render();
  const trigger = host.querySelector('button[aria-label="Filter by tag"]');
  assert.equal(trigger?.textContent, 'All tags');
  assert.ok(host.querySelector('li[aria-label="Roster.xlsx"]') && host.querySelector('li[aria-label="Keys.xlsx"]'));
  wiring.catalog = [make('roster', 'Roster.xlsx', { pinned: true, tags: ['Fall'] }), make('keys', 'Keys.xlsx', { pinned: false, tags: [] })];
  await render();
  assert.equal(host.querySelector('button[aria-label="Filter by tag"]')?.textContent, 'All tags');
  assert.ok(host.querySelector('li[aria-label="Roster.xlsx"]') && host.querySelector('li[aria-label="Keys.xlsx"]'));
});

it('shows a toast when the command is refused', async () => {
  wiring.changeLibrary = vi.fn(async () => ({ state: 'refused', message: 'The library changed, try again' }));
  await render();
  await click(host.querySelector('button[aria-label="Pin Keys.xlsx"]'));
  assert.match(document.body.textContent ?? '', /The library changed, try again/u);
  assert.doesNotMatch(document.body.textContent ?? '', /Could not save the change/u);
});

const row = () => host.querySelector('li[aria-label="Keys.xlsx"]')?.textContent ?? '';
const addFall = async () => {
  await click(host.querySelector('button[aria-label="Add a tag to Keys.xlsx"]'));
  await click(byText('[role="menuitemcheckbox"]', 'Fall'));
};

it('shows a tag at once and says nothing when it saves', async () => {
  const answer = Promise.withResolvers<{ state: string }>();
  wiring.changeLibrary = vi.fn(() => answer.promise);
  await render();
  await addFall();
  assert.match(row(), /Fall/u);
  wiring.catalog = [make('roster', 'Roster.xlsx', { pinned: true, tags: ['Fall'] }), make('keys', 'Keys.xlsx', { pinned: false, tags: ['Fall'] })];
  await act(async () => answer.resolve({ state: 'confirmed' }));
  assert.match(row(), /Fall/u);
  assert.doesNotMatch(document.body.textContent ?? '', /Could not|confirmed/u);
});

it.each([
  ['The library changed, try again', /The library changed, try again/u],
  [ERROR_CATALOG.WORKBOOK_VERSION_CONFLICT.text, /Changed elsewhere, try again/u],
  [ERROR_CATALOG.WORKBOOK_NOT_FOUND.text, /Could not save the tags, try again/u],
])('reverts the tag and says what to do next when the save is refused with %s', async (message, sentence) => {
  const answer = Promise.withResolvers<{ state: string; message: string }>();
  wiring.changeLibrary = vi.fn(() => answer.promise);
  await render();
  await addFall();
  assert.match(row(), /Fall/u);
  await act(async () => answer.resolve({ state: 'refused', message }));
  assert.doesNotMatch(row(), /Fall/u);
  assert.match(document.body.textContent ?? '', sentence);
});

it('sends a second tag change after the first and keeps the newest shown', async () => {
  const first = Promise.withResolvers<{ state: string }>();
  wiring.changeLibrary = vi.fn().mockReturnValueOnce(first.promise).mockReturnValue(new Promise(() => {}));
  await render();
  await addFall();
  await click(byText('[role="menuitemcheckbox"]', 'Fall'));
  assert.equal(wiring.changeLibrary.mock.calls.length, 1);
  assert.doesNotMatch(row(), /Fall/u);
  await act(async () => first.resolve({ state: 'confirmed' }));
  assert.deepEqual(wiring.changeLibrary.mock.calls.map(call => call[1] as unknown), [{ kind: 'set-tags', tags: ['Fall'] }, { kind: 'set-tags', tags: [] }]);
  assert.doesNotMatch(row(), /Fall/u);
});

// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, it, vi } from 'vitest';
import { ViewNavigationContext, type ViewRoute } from '../../../../../src/dashboard/app/navigation/view-route-model.js';
import { DashboardClientError } from '../../../../../src/dashboard/client/errors.js';
import type { DashboardClient } from '../../../../../src/dashboard/client/index.js';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { DashboardAccessContext } from '../../../../../src/dashboard/state/client-context-model.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import { useWorkbookSession } from '../../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { newEditableWorkbook } from '../../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js';
import { SheetsV2 } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js';
import { sheetsStoryServer } from '../../../../support/fixtures/dashboard/spreadsheets-story-fixtures.js';
import { FixtureCommandBinding } from '../../../../support/helpers/dashboard/command-binding.js';
import { createDashboardAppMount } from '../../../../support/helpers/dashboard/dashboard-app-mount.js';
import { createRunJourneyWorld } from '../../../../support/helpers/dashboard/run-journey-world.js';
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
  vi.stubGlobal('ClipboardItem', class {});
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
    assert.equal(button('Copy') === undefined, true, 'a selection adds no Copy button');
    await act(async () => {
      picked.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true, cancelable: true }));
    });
    assert.equal(write.mock.calls.length, 1);
    write.mockClear();
    open.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
    await act(async () => pending.reject(new Error('Synthetic save reply lost')));
    await vi.waitFor(() => assert.ok(button('Reload columns')));
    await click(button('Reload columns'));
    assert.ok(button('Reload columns'));
    assert.equal(picked.getAttribute('data-selected'), 'true');
    const reload = Promise.withResolvers<Opened>();
    open.mockReturnValueOnce(reload.promise);
    await click(button('Reload columns'));
    await act(async () => { preview.focus(); });
    await act(async () => reload.resolve(replacementRead(original, reorder)));
    await vi.waitFor(() => assert.equal(button('Reload columns') === undefined, true, 'Reload action disappears'));
    assert.equal(viewport() === preview, true, 'Reload preserves the worksheet viewport');
    assert.equal(preview.scrollTop, 56);
    assert.equal(document.activeElement === preview, true, 'Reload preserves worksheet viewport focus');
    assert.equal(preview.querySelector('[data-selected="true"]') === null, true, 'Reload clears the stale selection');
    assert.equal(button('Copy') === undefined, true, 'Reload adds no Copy button');
    const shortcut = new KeyboardEvent('keydown', { key: 'c', metaKey: true, bubbles: true, cancelable: true });
    await act(async () => preview.dispatchEvent(shortcut));
    assert.equal(shortcut.defaultPrevented, false);
    assert.equal(write.mock.calls.length, 0);
    if (reorder) {
      for (const [key, shiftKey] of [['ArrowDown', false], ['ArrowRight', true]] as const) {
        await act(async () => {
          document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }));
        });
      }
      const selected = preview.querySelectorAll('[data-selected="true"]');
      assert.equal(selected.length, 2);
      assert.ok(selected[0] === cell());
      assert.ok(selected[1] === document.activeElement);
      assert.equal(selected[1].getAttribute('data-cell'), '0:1');
      assert.equal(host.querySelector('section[aria-label="Preview"] [aria-live="polite"]')?.textContent, 'A1 to B1 selected');
    }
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
    const panel = () => view.host.querySelector('aside[aria-label="Columns"]');
    const field = (name: string) => panel()?.querySelector(`button[aria-label="${name}"]`);
    const legalName = () => field('Legal name column, Name');
    const employeeNotes = () => field('Employee ID column, Notes');
    await vi.waitFor(() => assert.ok(legalName()));
    await click(field('Employee ID column, Employee ID'));
    await click(menuChoice('Notes'));
    await vi.waitFor(() => assert.equal(save.mock.calls.length, 1));
    await click(legalName());
    await click(menuChoice('None'));
    assert.equal(legalName() === null, true, 'The in-flight edit clears Legal name');
    assert.ok(employeeNotes());
    await act(async () => finish.resolve());
    const reload = () => view.button('Reload columns');
    await vi.waitFor(() => assert.ok(reload()));
    assert.equal(open.mock.calls.length, 3);
    const committed = await client.workbookOpen('plain');
    assert.equal(committed.version, original.version + 1);
    assert.deepEqual(committed.workbook.sheets[0].columnBindings?.map(binding => binding.fieldId), [null, 'fullName', 'eid']);
    assert.deepEqual(save.mock.calls, [['plain', original.version, committed.workbook]]);
    open.mockResolvedValueOnce({ ...committed, workbook: original.workbook });
    await click(reload());
    assert.ok(view.button('Open it'), 'A divergent successor offers explicit discard');
    const heldPanel = panel();
    assert.ok(heldPanel);
    const heldMappings = [...heldPanel.querySelectorAll(':scope > div')]
      .map(row => [...row.children].map(cell => cell.textContent?.trim()));
    assert.deepEqual(heldMappings.filter(([label]) => label === 'Employee ID'), [['Employee ID', 'Notes']]);
    assert.deepEqual(heldMappings.filter(([label]) => label === 'Legal name'), [], 'The held draft omits the cleared optional mapping');
    assert.equal(employeeNotes() === null, true, 'The held mapping is read-only until the save is reconciled');
    assert.equal(heldPanel.querySelector('button[data-mapping-field]') === null, true);
    assert.equal(save.mock.calls.length, 1);
    await click(view.button('Spreadsheets'));
    await click(view.row());
    await click(reload());
    await vi.waitFor(() => assert.ok(employeeNotes(), 'The confirmed Employee ID mapping is editable again'));
    assert.equal(reload() === undefined, true, 'Reload action disappears after confirming the first save');
    assert.match(pageText(), /Unsaved column changes/u);
    assert.match(pageText(), /Later column changes are still unsaved/u);
    assert.doesNotMatch(pageText(), /(?:^|[^a-z])Column save confirmed/u);
    assert.equal(panel()?.querySelector('button[aria-label^="Legal name column,"]') === null, true, 'Legal name remains cleared after recovery');
    await click(employeeNotes());
    assert.equal(menuChoice('Name')?.getAttribute('aria-checked'), 'false', 'The cleared Name column is available in the recovered draft');
    assert.equal(menuChoice('Notes')?.getAttribute('aria-checked'), 'true', 'Employee ID still uses Notes');
    assert.equal(open.mock.calls.length, 5);
    assert.equal(save.mock.calls.length, 1);
    assert.deepEqual(await client.workbookOpen('plain'), committed);
  });
});
it('keeps later mapping edits until the operator discards them and opens a newer saved revision', async () => {
  const posts: string[] = [];
  const { client } = sheetsStoryServer({ seed: 'few', beforeRequest: (url, init) => {
    if (init?.method === 'POST') posts.push(url.pathname);
  } });
  const original = await client.workbookOpen('plain'), served = { ...client };
  const finish = Promise.withResolvers<void>();
  const open = vi.spyOn(served, 'workbookOpen');
  const save = vi.spyOn(served, 'workbookSave').mockImplementationOnce(async () => {
    await finish.promise;
    open.mockRejectedValueOnce(new Error('First readback lost')).mockRejectedValueOnce(new Error('Second readback lost'));
    throw new Error('Save reply lost');
  });
  await withOnboarding(served, async ({ host, button, row }) => {
    const field = (label: string) => host.querySelector(`button[aria-label="${label}"]`);
    const panel = () => host.querySelector('aside[aria-label="Columns"]')?.textContent ?? '';
    const reload = () => button('Reload columns');
    const discardLabel = 'Discard';
    const discard = () => button('Open it');
    const dialog = () => [...document.body.querySelectorAll('[role="dialog"][aria-labelledby]')].find(surface => {
      const title = document.getElementById(surface.getAttribute('aria-labelledby') ?? '');
      return title !== null && surface.contains(title) && title.textContent?.trim() === 'Discard column changes?';
    });
    await vi.waitFor(() => assert.ok(field('Legal name column, Name')));
    await click(field('Legal name column, Name'));
    await click(menuChoice('None'));
    await vi.waitFor(() => assert.equal(save.mock.calls.length, 1));
    await click(field('Employee ID column, Employee ID'));
    await click(menuChoice('Notes'));
    await act(async () => finish.resolve());
    await vi.waitFor(() => assert.ok(reload()));
    const [preview, ...readbacks] = open.mock.calls;
    assert.ok(preview);
    assert.equal(preview.length, 2);
    assert.equal(preview[0], 'plain');
    assert.ok(preview[1] instanceof AbortSignal);
    assert.deepEqual(readbacks, [['plain'], ['plain']]);
    open.mockResolvedValueOnce(original);
    await click(reload());
    assert.equal([...open.mock.calls].length, 4, 'Reload reads the original revision after both failed readbacks');
    assert.ok(reload());
    assert.equal(discard() === undefined, true, 'The original revision offers no discard action');
    assert.match(host.querySelector('[data-column-save]')?.textContent ?? '', /Save not confirmed, your edits are kept/u);
    assert.match(panel(), /Employee IDNotes/u);
    const conflicting = await client.workbookSave('plain', original.version, original.workbook);
    assert.equal(conflicting.version, original.version + 1);
    await click(reload());
    await vi.waitFor(() => assert.ok(discard()));
    assert.match(panel(), /Employee IDNotes/u);
    assert.equal(field('Employee ID column, Employee ID') === null, true, 'The saved mapping remains unopened');
    const back = button('Spreadsheets');
    assert.ok(back);
    await act(async () => back.focus());
    await click(back);
    assert.equal(document.activeElement === row(), true, 'Back returns focus to the workbook row');
    await click(row());
    assert.match(panel(), /Employee IDNotes/u);
    assert.equal([...open.mock.calls].length, 5, 'Reopening retains the held draft without another read');
    const earlierReload = Promise.withResolvers<Opened>(), latestReload = Promise.withResolvers<Opened>();
    open.mockReturnValueOnce(earlierReload.promise).mockReturnValueOnce(latestReload.promise);
    const beforeReloads = open.mock.calls.length;
    await click(reload());
    await vi.waitFor(() => assert.equal(open.mock.calls.length, beforeReloads + 1));
    await click(reload());
    await act(async () => earlierReload.resolve(conflicting));
    await vi.waitFor(() => assert.equal(open.mock.calls.length, beforeReloads + 2));
    assert.equal(discard() === undefined, true, 'A superseded reload cannot offer discard while the current reload is pending');
    assert.match(panel(), /Employee IDNotes/u);
    await act(async () => latestReload.resolve(conflicting));
    const trigger = discard();
    assert.ok(trigger);
    await act(async () => trigger.focus());
    await click(trigger);
    const cancel = await vi.waitFor(() => {
      const control = dialog()?.querySelector('button[data-confirm-cancel]');
      assert.ok(control, 'The discard dialog contains Cancel');
      assert.equal(document.activeElement === control, true, 'The discard dialog focuses Cancel');
      return control;
    });
    assert.match(panel(), /Employee IDNotes/u);
    await act(async () => cancel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    await vi.waitFor(() => {
      assert.equal(dialog() === undefined, true, 'Escape closes the discard dialog');
      assert.equal(document.activeElement === trigger, true, 'Escape restores focus to the discard action');
    });
    assert.match(panel(), /Employee IDNotes/u);
    await click(trigger);
    const confirm = await vi.waitFor(() => {
      const control = [...(dialog()?.querySelectorAll('button') ?? [])].find(node => node.textContent?.trim() === discardLabel);
      assert.ok(control, 'The discard dialog contains the confirmation button');
      return control;
    });
    const confirmationRead = Promise.withResolvers<Opened>();
    open.mockReturnValueOnce(confirmationRead.promise);
    const beforeConfirmation = open.mock.calls.length;
    await click(confirm);
    await click(confirm);
    assert.equal(open.mock.calls.length, beforeConfirmation + 1, 'Repeated confirmation shares the pending read');
    await act(async () => confirm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    await vi.waitFor(() => {
      assert.equal(dialog() === undefined, true);
      assert.equal(document.activeElement === trigger, true, 'Escape restores focus to the discard action while confirmation is pending');
    });
    await act(async () => confirmationRead.resolve(conflicting));
    assert.match(panel(), /Employee IDNotes/u);
    assert.ok(discard());
    await click(discard());
    const advancedConfirm = await vi.waitFor(() => {
      const control = [...(dialog()?.querySelectorAll('button') ?? [])].find(node => node.textContent?.trim() === discardLabel);
      assert.ok(control);
      return control;
    });
    const latest = await client.workbookSave('plain', conflicting.version, original.workbook);
    assert.equal(latest.version, original.version + 2);
    const reads = open.mock.calls.length;
    await click(advancedConfirm);
    await vi.waitFor(() => {
      assert.equal(dialog() === undefined, true, 'Changed revision closes the confirmation');
      assert.ok(reload(), 'Changed revision requires a fresh Reload');
      assert.equal(document.activeElement === reload(), true, 'Changed revision restores focus to Reload');
    });
    assert.equal(open.mock.calls.length, reads + 1);
    assert.match(panel(), /Employee IDNotes/u);
    assert.equal(save.mock.calls.length, 1);
    for (const inconclusive of [undefined, conflicting, { ...latest, workbook: { ...latest.workbook, name: 'Conflicting synthetic content' } }]) {
      await click(reload());
      await click(discard());
      const action = await vi.waitFor(() => {
        const control = [...(dialog()?.querySelectorAll('button') ?? [])].find(node => node.textContent?.trim() === discardLabel);
        assert.ok(control);
        return control;
      });
      if (inconclusive) open.mockResolvedValueOnce(inconclusive);
      else open.mockRejectedValueOnce(new Error('Synthetic confirmation read unavailable'));
      await click(action);
      await vi.waitFor(() => {
        assert.equal(dialog() === undefined, true);
        assert.ok(reload());
        assert.equal(document.activeElement === reload(), true, 'Inconclusive confirmation restores focus to Reload');
      });
      assert.match(panel(), /Employee IDNotes/u);
      assert.equal(save.mock.calls.length, 1);
    }
    await click(reload());
    await click(discard());
    const finalConfirm = await vi.waitFor(() => {
      const control = [...(dialog()?.querySelectorAll('button') ?? [])].find(node => node.textContent?.trim() === discardLabel);
      assert.ok(control);
      return control;
    });
    await click(finalConfirm);
    await vi.waitFor(() => assert.ok(field('Employee ID column, Employee ID')));
    assert.ok(field('Legal name column, Name'));
    assert.equal(discard() === undefined, true, 'The discard action disappears after opening the saved revision');
    assert.equal(reload() === undefined, true, 'The reload action disappears after opening the saved revision');
    await vi.waitFor(() => {
      assert.equal(dialog() === undefined, true, 'Confirmation closes the discard dialog');
      assert.equal(document.activeElement === button('Spreadsheets'), true, 'Confirmation returns focus to Back');
    });
    assert.doesNotMatch(pageText(), /(?:Earlier column|Column) save confirmed/u);
    assert.equal(save.mock.calls.length, 1);
    assert.deepEqual(posts, ['/api/v1/workbooks/plain/save', '/api/v1/workbooks/plain/save']);
    assert.deepEqual(await client.workbookOpen('plain'), latest);
  });
});
it('holds a queued worksheet copy across duplicate activation, Back, reopen and Reload', async () => {
  const { client } = sheetsStoryServer({ seed: 'mixed' }), served = { ...client };
  const initial = await client.workbookOpen('plain');
  const response = Promise.withResolvers<void>();
  const open = vi.spyOn(served, 'workbookOpen');
  let queued: Parameters<DashboardClient['workbookCopyMapping']> | undefined;
  const copy = vi.spyOn(served, 'workbookCopyMapping').mockImplementationOnce(async (...request) => {
    queued = request;
    await response.promise;
    throw new DashboardClientError({ kind: 'http', status: 500, code: 'WORKBOOK_STORAGE_FAILED', message: 'Receipt unavailable.' });
  });
  const proof = vi.spyOn(served, 'workbookSaveState').mockImplementation(async id => {
    const { libraryId, createdAt, version } = await client.workbookOpen(id);
    return { libraryId, createdAt, version, hasQueuedOperation: queued !== undefined };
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
    const reload = () => view.button('Reload columns');
    await vi.waitFor(() => assert.ok(reload()));
    assert.equal(button() === undefined, true, 'Copy while the previous copy is held');
    const back = view.button('Spreadsheets');
    assert.ok(back);
    await act(async () => back.focus());
    await click(back);
    assert.equal(document.activeElement === view.row(), true, 'Back returns focus to the workbook row');
    await click(view.row());
    assert.ok(reload());
    assert.equal(button() === undefined, true, 'Copy after reopening the held workbook');
    await click(reload());
    assert.deepEqual(proof.mock.calls, [[initial.libraryId]]);
    assert.ok(reload());
    assert.equal(button() === undefined, true, 'Copy after a Reload that finds a queued operation');
    assert.equal(open.mock.calls.length, 3);
    assert.deepEqual(queued, calls[0]);
    assert.ok(queued);
    const completed = await client.workbookCopyMapping(...queued);
    queued = undefined;
    assert.equal(completed.version, initial.version + 1);
    await click(reload());
    await vi.waitFor(() => assert.ok(button()));
    assert.equal(reload() === undefined, true, 'Reload action disappears after confirming the copy');
    assert.deepEqual(copy.mock.calls, calls);
    assert.equal(open.mock.calls.length, 4);
    assert.deepEqual(proof.mock.calls, [[initial.libraryId]]);
    assert.deepEqual(await client.workbookOpen('plain'), completed);
  });
});
async function mountVisit(screen: ReturnType<typeof createDashboardAppMount>, client: DashboardClient, spreadsheet: string) {
  let change: ((id: string | undefined, replaceAuthority: boolean, access: 'installed' | 'sample') => void) | undefined;
  function Library() {
    const [view, setView] = useState<ViewRoute>({ spreadsheet });
    const [nowIso, setNowIso] = useState<string>();
    const [access, setAccess] = useState<'installed' | 'sample'>('installed');
    change = (id, replaceAuthority, nextAccess) => {
      setAccess(nextAccess);
      if (replaceAuthority) setNowIso('2026-08-03T10:06:00.000-07:00');
      setView(current => ({ ...current, spreadsheet: id }));
    };
    const adapter = useWorkbookSession(client);
    const navigation = { view, start: false, setStart: () => undefined,
      update: (patch: Partial<ViewRoute>) => setView(current => ({ ...current, ...patch })) };
    return createElement(DashboardAccessContext.Provider, { value: access },
      createElement(FixtureCommandBinding, { actorId: 'local-operator', nowIso, children:
      createElement(ViewNavigationContext.Provider, { value: navigation }, view.spreadsheet !== undefined ? createElement(SheetsV2) : null,
        createElement('button', { onClick: () => void adapter.list() }, 'Refresh list')) }));
  }
  await screen.mountSurface(client, createElement(ToastProvider, { hold: true, children: createElement(TooltipProvider, null, createElement(Library)) }));
  return (id?: string, replaceAuthority = false, access: 'installed' | 'sample' = 'installed') => act(async () => {
    assert.ok(change);
    change(id, replaceAuthority, access);
  });
}
const named = (name: string) => [...document.querySelectorAll('button')].find(node => node.textContent?.trim() === name);
const field = (name: string) => document.querySelector(`button[aria-label="${name}"]`);
const alerts = () => [...document.querySelectorAll('[data-slot="toast"][role="alert"]:not([data-ending-style])')]
  .map(node => node.querySelector('[data-slot="toast-title"]')?.textContent);
type World = ReturnType<typeof createRunJourneyWorld>;
async function clearId({ waitFor }: Awaited<ReturnType<World['open']>>) {
  await click(await waitFor(() => field('Employee ID column, Employee ID'), 'the Employee ID mapping'));
  await click(await waitFor(() => menuChoice('None'), 'the clear option'));
}
function twoSheets() {
  const document = newEditableWorkbook(), first = document.sheets[0];
  const second = { ...first, id: 'sheet-2', name: 'Sheet 2',
    columnBindings: first.columnBindings?.map(binding => ({ ...binding, id: `second-${binding.id}`, fieldId: null, basis: 'unmapped' as const })) };
  return { ...document, sheets: [first, second] };
}
describe('reopening after a mapping conflict', () => {
  const world = createRunJourneyWorld(), screen = createDashboardAppMount();
  afterEach(async () => {
    await screen.dispose();
    await world.cleanup();
  }, 60_000);
  async function holdConflict(command: 'save' | 'copy', change: 'current' | 'switch' | 'authority' | 'away' | 'awayAuthority' | 'awayAccess') {
    const relay = await world.open(), { client } = relay;
    await client.readProfileSession();
    const original = await client.workbookCreate({ ...twoSheets(), name: 'First.xlsx' });
    const other = await client.workbookCreate({ ...newEditableWorkbook(), name: 'Other.xlsx' });
    const release = Promise.withResolvers<void>();
    let received: unknown;
    const hold = (request: Promise<Opened>) => request.catch(async error => {
      received = error;
      await release.promise;
      throw error;
    });
    const served = { ...client };
    const save = vi.spyOn(served, 'workbookSave'), copy = vi.spyOn(served, 'workbookCopyMapping');
    save.mockImplementationOnce((...args) => hold(client.workbookSave(...args)));
    copy.mockImplementationOnce((...args) => hold(client.workbookCopyMapping(...args)));
    const list = vi.spyOn(served, 'workbookList');
    const select = await mountVisit(screen, served, original.libraryId);
    await relay.waitFor(() => field('Employee ID column, Employee ID'), 'the original workbook');
    const newer = await client.workbookSave(original.libraryId, original.version, original.workbook);
    if (command === 'save') await clearId(relay);
    else await click(await relay.waitFor(() => named('Use for all 2 worksheets'), 'the copy control'));
    const refusal = await relay.waitFor(() => received, 'the real client refusal');
    assert.ok(refusal instanceof DashboardClientError);
    assert.equal(refusal.kind, 'http');
    assert.equal(refusal.code, 'WORKBOOK_VERSION_CONFLICT');
    assert.deepEqual(alerts(), []);
    if (change === 'switch') {
      await select(other.libraryId);
      await relay.waitFor(() => document.querySelector('[role="group"][aria-label="Other.xlsx"] [data-mapping-field]'), 'the other workbook');
    } else if (change === 'authority') {
      await select(original.libraryId, true);
      await relay.waitFor(() => list.mock.calls[1], 'the replacement authority list');
    } else if (change === 'away' || change === 'awayAuthority' || change === 'awayAccess') {
      await select();
      assert.ok(document.querySelector('[data-sheet]') === null);
      assert.ok(named('Refresh list'));
      if (change === 'awayAccess') {
        await select(undefined, false, 'sample');
        await select();
      }
      if (change === 'awayAuthority') await select(undefined, true);
    }
    const sent = (command === 'save' ? save : copy).mock.results[0];
    assert.ok(sent.type === 'return');
    await act(async () => {
      release.resolve();
      await assert.rejects(sent.value, { code: 'WORKBOOK_VERSION_CONFLICT' });
    });
    assert.equal(save.mock.calls.length, command === 'save' ? 1 : 0);
    assert.equal(copy.mock.calls.length, command === 'copy' ? 1 : 0);
    assert.deepEqual(await client.workbookOpen(original.libraryId), newer);
    assert.deepEqual(await client.workbookOpen(other.libraryId), other);
    return { relay, client, original, newer, list, save, copy, select };
  }
  it.each([
    { command: 'save', change: 'away', expected: ['Save conflict for First.xlsx, reopen it'] },
    { command: 'copy', change: 'away', expected: ['Copy conflict for First.xlsx, reopen it'] },
    { command: 'save', change: 'awayAuthority', expected: [] },
    { command: 'copy', change: 'awayAuthority', expected: [] },
    { command: 'save', change: 'awayAccess', expected: [] },
    { command: 'copy', change: 'awayAccess', expected: [] },
  ] as const)('reports a sent $command conflict after $change only with uninterrupted installed authority', async ({ command, change, expected }) => {
    const { relay, original, select } = await holdConflict(command, change);
    assert.deepEqual(alerts(), expected);
    await select(original.libraryId);
    await relay.waitFor(() => document.querySelector('[role="group"][aria-label="First.xlsx"] [aria-label="Preview"]'), 'the reopened workbook');
    assert.deepEqual(alerts(), expected);
  }, 180_000);
  it.each(['save', 'copy'] as const)('holds a sent %s without feedback when the authority changes before a conflict arrives', async command => {
    const { list } = await holdConflict(command, 'authority');
    assert.deepEqual(alerts(), []);
    assert.ok(named('Reload columns'));
    assert.ok(document.querySelector('[data-mapping-field]') === null);
    assert.equal(list.mock.calls.length, 2);
  }, 180_000);
  it.each([
    { command: 'save', change: 'current', alert: 'Changed elsewhere, reopen this spreadsheet' },
    { command: 'copy', change: 'current', alert: 'Changed elsewhere, reopen this spreadsheet' },
    { command: 'save', change: 'switch', alert: 'Save conflict for First.xlsx, reopen it' },
    { command: 'copy', change: 'switch', alert: 'Copy conflict for First.xlsx, reopen it' },
  ] as const)('saves the next edit after one close and reopen following a $command conflict on $change', async ({ command, change, alert }) => {
    const { relay, client, original, newer, list, save, copy, select } = await holdConflict(command, change);
    assert.deepEqual(alerts(), [alert]);
    assert.equal(list.mock.calls.length, 1);
    const stale = Promise.withResolvers<Awaited<ReturnType<DashboardClient['workbookList']>>>();
    if (change === 'switch') {
      await select(original.libraryId);
      list.mockReturnValueOnce(stale.promise);
      await click(named('Refresh list'));
      assert.equal(list.mock.calls.length, 2);
    }
    await click(await relay.waitFor(() => named('Spreadsheets'), 'the workbook breadcrumb'));
    if (command === 'save') await click(await relay.waitFor(() => named('Discard edits'), 'the discard confirmation'));
    await click(await relay.waitFor(() => document.querySelector<HTMLElement>(`li[data-sheet="${original.libraryId}"]`), 'the workbook row'));
    if (change === 'switch') {
      assert.equal(list.mock.calls.length, 3);
      const previous = list.mock.results[0];
      assert.ok(previous.type === 'return');
      await act(async () => stale.resolve(await previous.value));
    }
    await clearId(relay);
    const write = await relay.waitFor(() => save.mock.results[command === 'save' ? 1 : 0], 'the next user edit');
    assert.ok(write.type === 'return');
    await act(async () => { await write.value; });
    await relay.waitFor(() => document.querySelector('aside[aria-label="Columns"]')?.textContent?.includes('Saving') === false
      && !document.querySelector('[data-column-save]') || undefined, 'the confirmed edit');
    const stored = await client.workbookOpen(original.libraryId);
    assert.equal(newer.version, original.version + 1);
    assert.equal(stored.version, newer.version + 1);
    assert.deepEqual(stored.workbook.sheets[0].columnBindings?.map(binding => binding.fieldId), ['fullName', null, 'roster.notes']);
    assert.deepEqual(save.mock.calls.at(-1), [original.libraryId, newer.version, stored.workbook]);
    assert.equal(save.mock.calls.length, command === 'save' ? 2 : 1);
    assert.equal(copy.mock.calls.length, command === 'copy' ? 1 : 0);
    assert.equal(list.mock.calls.length, change === 'switch' ? 3 : 2);
    assert.deepEqual(alerts(), [alert]);
    assert.ok(field('Employee ID column, not mapped'));
  }, 180_000);
});

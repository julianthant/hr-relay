import assert from 'node:assert/strict';
import { act, createElement, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, vi } from 'vitest';
import { ViewNavigationContext } from '../../../../src/dashboard/app/navigation/view-route-model.js';
import { ToastProvider, TooltipProvider } from '../../../../src/dashboard/ds/ui.js';
import { DashboardClientProvider } from '../../../../src/dashboard/state/client-context.js';
import { DashboardAccessContext, useDashboardClient, useDashboardCommandBinding } from '../../../../src/dashboard/state/client-context-model.js';
import { useLibrarySheets } from '../../../../src/dashboard/state/search-wiring-adapter.js';
import { useWorkbookSession } from '../../../../src/dashboard/state/spreadsheet-wiring-adapter.js';
import { freshLaunchDraft } from '../../../../src/dashboard/surfaces/run-start/run-launch-draft-model.js';
import { useRunStartSpreadsheets } from '../../../../src/dashboard/surfaces/run-start/run-start-spreadsheets-model.js';
import { useHubAssistant } from '../../../../src/dashboard/surfaces/shell/hub-assistant-model.js';
import { StartupLoading } from '../../../../src/dashboard/surfaces/shell/startup-loading.js';
import { SheetsV2 } from '../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js';
import { newEditableWorkbook } from '../../../../src/dashboard/surfaces/spreadsheets/spreadsheet-editor-model.js';
import { FixtureCommandBinding } from './command-binding.js';
import { createRunJourneyWorld } from './run-journey-world.js';
import { libraryTraffic } from './idle-library-traffic.js';
import { dialogFixtures } from './run-start-dialog-fixtures.js';

const world = createRunJourneyWorld();
let root: Root | undefined;
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await act(async () => root?.unmount());
  root = undefined;
  document.body.replaceChildren();
  window.history.replaceState(null, '', '/');
  await world.cleanup();
}, 60_000);

type View = { selected?: string; sheets?: boolean; search?: boolean; start?: boolean; sample?: boolean; nowIso?: string };
const workflow = { ...dialogFixtures().WORKFLOWS[0], workbookCheck: { id: 'reference-check', keyFieldId: 'eid' } } as const;
export const sheet = 'Library.xlsx';

function visibilityControl() {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
  return (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state);
    document.dispatchEvent(new Event('visibilitychange'));
  };
}

export async function library(workbook = newEditableWorkbook()) {
  const relay = await world.open();
  await relay.client.readProfileSession();
  const saved = await relay.client.workbookCreate({ ...workbook, name: sheet });
  const net = libraryTraffic(relay.origin);
  await net.client.readProfileSession();
  const show = visibilityControl();
  window.history.replaceState(null, '', '/?settings=spreadsheets');
  root = createRoot(document.body.appendChild(document.createElement('div')));
  let session: ReturnType<typeof useWorkbookSession> | undefined;
  function Consumers({ sheets, search, start }: View) {
    const client = useDashboardClient();
    const epoch = useDashboardCommandBinding()?.authority.epoch;
    session = useWorkbookSession(client, epoch);
    useHubAssistant(() => {});
    const palette = useLibrarySheets(client, Boolean(search), epoch);
    const launch = useRunStartSpreadsheets(Boolean(start), [workflow], workflow.workflowId, freshLaunchDraft(workflow));
    return createElement('div', null, sheets && createElement(SheetsV2),
      search && createElement('output', { id: 'search' }, palette.unavailable ?? palette.sheets.map(item => item.name).join()),
      start && createElement('output', { id: 'launch' }, launch.library.compatibility?.libraries.length));
  }
  async function render(view: View) {
    const value = { view: { spreadsheet: view.selected ?? null }, start: false, setStart() {}, update() {} };
    const panel = createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(Consumers, view)));
    const children = createElement(ViewNavigationContext.Provider, { value }, panel);
    const binding = createElement(FixtureCommandBinding, { actorId: 'local-operator', nowIso: view.nowIso, children });
    const access = createElement(DashboardAccessContext.Provider, { value: view.sample ? 'sample' : 'installed' }, binding);
    const app = createElement(DashboardClientProvider, { client: net.client, children: createElement(StartupLoading, null, access) });
    await act(async () => root?.render(createElement(StrictMode, null, app)));
  }
  function adapter() {
    assert.ok(session);
    return session;
  }
  async function flush() {
    await act(async () => { await Promise.all(net.pending); });
  }
  async function verify(writes: string[] = [], other: string[] = [], errors: string[] = [], expected = saved) {
    await flush();
    assert.deepEqual(net.writes, writes);
    assert.deepEqual(net.other, other);
    assert.deepEqual(net.diagnostics.map(report => report.reason), errors);
    assert.deepEqual(relay.stored.runs(), []);
    assert.equal(relay.stored.writeIntents(), 0);
    assert.deepEqual(relay.stored.writeAttempts(), []);
    assert.deepEqual(await relay.client.workbookOpen(saved.libraryId), expected);
  }
  return { ...net, render, show, adapter, verify, relay, saved, flush };
}

export async function retainedMapping() {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const workbook = newEditableWorkbook();
  const first = workbook.sheets[0];
  const second = { ...first, id: 'second', name: 'Second', rows: first.rows.map(row => ({ ...row, id: 'second-' + row.id })),
    columnBindings: first.columnBindings?.map(binding => ({ ...binding, id: 'second-' + binding.id, fieldId: null, basis: 'unmapped' as const })) };
  const h = await library({ ...workbook, sheets: [first, second] });
  const otherFile = await h.relay.client.workbookCreate({ ...workbook, name: 'Other.xlsx' });
  const view = { sheets: true, selected: h.saved.libraryId };
  await h.render(view);
  await h.flush();
  h.check(1, 1);
  assert.ok(document.querySelector('button[aria-label="Employee ID column, Employee ID"]'));
  await h.render({});
  return { ...h, view, otherFile, path: '/api/v1/workbooks/' + h.saved.libraryId };
}

export async function clearColumn(label = 'Employee ID column, Employee ID') {
  const trigger = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
  assert.ok(trigger);
  await act(async () => trigger.click());
  const none = [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find(item => item.textContent === 'None');
  assert.ok(none);
  await act(async () => none.click());
}

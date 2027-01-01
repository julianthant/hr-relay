// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, it } from 'vitest';
import { DashboardApp } from '../../../src/dashboard/app/dashboard-app.js';
import { createDashboardClient, DashboardClientError, type DashboardClient } from '../../../src/dashboard/client/index.js';
import { IdentityGateDetailWireSchema, RunDetailSectionResponseSchema, RunDetailWireSchema } from '../../../src/models/dashboard/run-detail.js';
import { DashboardDayWireSchema } from '../../../src/models/dashboard/projection.js';
import { FIXTURE_IDENTITY_GATE } from '../../support/fixtures/dashboard/run-detail/gates-park.js';
import { DashboardClientProvider } from '../../../src/dashboard/state/client-context.js';
import { RowRevisionSchema } from '../../../src/models/dashboard/primitives.js';
import { FIXTURE_DAY_WIRE, FIXTURE_IDS } from '../../support/helpers/dashboard/mock-world/fixture-queue.js';
import { CommandResultSchema, DashboardCommandRequestSchema, type DashboardCommandRequest } from '../../../src/rules/commands/commands.js';
import { MOCK_WORKFLOW_COMPOSITION, servedLogsComposition } from '../../support/helpers/dashboard/mock-world/workflow-composition.js';
import { serveRunPanel, streamingRunPanel } from '../../support/helpers/dashboard/serve-run-panel.js';
import { spokenText } from '../../support/helpers/dashboard/spoken-text.js';
import { createFixtureBff } from '../../support/helpers/dashboard/fixture-bff.js';
import { FIXTURE_DUO_KEYS } from '../../support/helpers/dashboard/profiles/fixture-profile-setup.js';

Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
Reflect.set(globalThis, 'ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
Reflect.set(globalThis, 'IntersectionObserver', class { observe() {} disconnect() {} });
let root: Root | undefined;
function textOf(node: Element | null): string { return node?.textContent ?? ''; }
afterEach(async () => { await act(async () => root?.unmount()); root = undefined; document.body.replaceChildren(); localStorage.clear(); window.history.replaceState(null, '', '/'); });

it('keeps Queue, run detail and attempt history usable with a retained undeclared workflow', async () => {
  const current = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.queuedRun);
  const retained = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.runningRun);
  assert(current?.parent === null && retained?.parent === null);
  const workflowId = 'retired-workflow';
  const displayName = 'Retained run name';
  const earlierName = 'Earlier retained run';
  const earlier = { ...retained, runId: '00000000-0000-4000-8000-000000000025', workflowId,
    startedAt: new Date(Date.parse(retained.startedAt) - 60_000).toISOString(), displayName: { state: 'present', value: earlierName } };
  const day = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE,
    queueSurfaces: [current, earlier, { ...retained, workflowId, attempt: 2, displayName: { state: 'present', value: displayName } }],
    attemptHistory: [current, earlier, retained].map(({ runId, startedAt, endedAt }) => ({ runId, startedAt, endedAt })),
    workflowCounts: [
      { workflowId: current.workflowId, count: 1, statusCounts: [{ status: current.status, count: 1 }] },
      { workflowId, count: 2, statusCounts: [{ status: retained.status, count: 2 }] },
    ],
  });
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: 'http://fixture.test', fetchImpl: async (url, init) => app.request(url, init) });
  const client: DashboardClient = { ...transport, subscribeDay: input => {
    input.onDay(day);
    input.onState({ state: 'live' });
    return { select() {}, close() {} };
  } };
  window.history.replaceState(null, '', `/?day=${day.day}`);
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition: servedLogsComposition }) })));

  const currentRow = host.querySelector(`[data-demo-row-id="${current.runId}"]`);
  const retainedRow = host.querySelector(`[data-demo-row-id="${retained.runId}"]`);
  assert(currentRow); assert(retainedRow);
  assert.ok(textOf(currentRow).includes(current.title));
  assert.ok(textOf(retainedRow).includes(displayName));
  assert.ok(textOf(retainedRow).includes('Unavailable workflow'));
  const open = retainedRow.querySelector<HTMLButtonElement>('[data-queue-open]');
  assert(open);
  await act(async () => open.click());
  const detail = textOf(host.querySelector('.dashboard-log-column'));
  assert.ok(detail.includes('Unavailable workflow'));
  assert.ok(detail.includes(displayName));
  assert.ok(host.querySelector(`[data-demo-row-id="${current.runId}"]`), 'opening a retained run keeps the current Queue available');

  assert.ok(!retainedRow.querySelector('button[aria-label^="Attempts for"]'), 'a row with one attempt offers no attempts menu');
  const earlierRow = host.querySelector(`[data-demo-row-id="${earlier.runId}"]`);
  assert(earlierRow);
  const earlierOpen = earlierRow.querySelector<HTMLButtonElement>('[data-queue-open]');
  assert(earlierOpen);
  await act(async () => earlierOpen.click());
  assert.ok(textOf(host.querySelector('.dashboard-log-column')).includes(earlierName));
});

it('mounts read-only retained Logs for an undeclared workflow and reaches them from Skip to run logs', async () => {
  const served = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.runningRun);
  assert(served?.parent === null);
  const workflowId = 'retired-workflow';
  const retained = { ...served, workflowId };
  const day = DashboardDayWireSchema.parse({ ...FIXTURE_DAY_WIRE,
    queueSurfaces: FIXTURE_DAY_WIRE.queueSurfaces.map(row => row.runId === retained.runId ? retained : row),
    workflowCounts: [...FIXTURE_DAY_WIRE.workflowCounts, { workflowId, count: 1, statusCounts: [{ status: retained.status, count: 1 }] }] });
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: 'http://fixture.test', fetchImpl: async (url, init) => app.request(url, init) });
  const titles: string[] = [];
  const client: DashboardClient = { ...transport,
    runDetail: async (runId, signal) => {
      const detail = await transport.runDetail(runId, signal);
      if (runId !== retained.runId) return detail;
      titles.push(detail.header.title);
      return RunDetailWireSchema.parse({ ...detail, captures: { state: 'absent', reason: 'not-captured' }, header: { ...detail.header, workflowId, workflowUnavailable: true } });
    },
    subscribeDay: input => { input.onDay(day); input.onState({ state: 'live' }); return streamingRunPanel(input, client); } };
  window.history.replaceState(null, '', `/?day=${day.day}&run=${retained.runId}&section=logs`);
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition: servedLogsComposition }) })));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });

  const logs = host.querySelector<HTMLElement>('[aria-label="Selected run logs"]');
  assert(logs, host.querySelector('.dashboard-log-column')?.textContent ?? '');
  assert.ok(logs.textContent?.includes('Unavailable workflow'));
  assert.equal(titles.length > 0, true, 'the served detail was read');
  assert.equal(logs.querySelector('h2')?.textContent, titles.at(-1));
  assert.ok(!logs.textContent?.includes("These logs don't match this run."));
  const skip = [...document.querySelectorAll('a')].find(link => link.textContent?.trim() === 'Skip to run logs');
  assert(skip);
  await act(async () => { skip.click(); });
  assert.ok(document.activeElement === logs, 'Skip to run logs focuses the mounted Logs region');
});

it('shows the day-loading failure for a selected run instead of calling the run absent', async () => {
  const run = FIXTURE_DAY_WIRE.queueSurfaces[0];
  assert(run);
  const error = new DashboardClientError({ kind: 'http', status: 503, code: 'DASHBOARD_READ_FAILED', message: 'day read failed' });
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: 'http://fixture.test', fetchImpl: async (url, init) => app.request(url, init) });
  const client = { ...transport, subscribeDay: (input: Parameters<typeof transport.subscribeDay>[0]) => {
    input.onState({ state: 'stopped', error });
    return { select() {}, close: () => undefined };
  } };
  window.history.replaceState(null, '', `/?day=${FIXTURE_DAY_WIRE.day}&run=${run.runId}&section=logs`);
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition: MOCK_WORKFLOW_COMPOSITION }) })));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
  const panel = host.querySelector('.dashboard-log-column');
  assert(panel);
  const text = panel.textContent ?? '';
  assert.ok(text.includes('No run open'), text);
  assert.equal(text.includes('Select a run'), false);
  assert.equal(text.includes('Could not open this run'), false);
  assert.ok((host.textContent ?? '').includes("Could not load the queue"), 'the queue column says the day failed');
  assert.equal(text.includes('is not in the queue'), false);
});

type QueueRun = (typeof FIXTURE_DAY_WIRE.queueSurfaces)[number];
type OneClickGate = ReturnType<typeof IdentityGateDetailWireSchema.parse>;

async function mountRunLogs(client: DashboardClient, run: QueueRun): Promise<HTMLElement> {
  window.history.replaceState(null, '', `/?day=${FIXTURE_DAY_WIRE.day}&run=${run.runId}&section=logs`);
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition: servedLogsComposition }) })));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  return host;
}

function gateConfirmButton(host: HTMLElement): { block: Element; approve: HTMLButtonElement } {
  const block = host.querySelector('form[aria-label="Is this the right person?"]');
  assert(block, host.querySelector('.dashboard-log-column')?.textContent ?? '');
  const approve = [...block.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Confirm');
  assert(approve); assert.equal(approve.disabled, false);
  return { block, approve };
}

function approvalDialogButton(): HTMLButtonElement {
  const dialog = document.querySelector('[role="dialog"]');
  assert(dialog);
  assert.ok(dialog.textContent?.includes('Approve this identity'), dialog.textContent ?? '');
  const confirm = [...dialog.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Approve');
  assert(confirm);
  return confirm;
}

async function assertRetainedConfirmationInert(input: { run: QueueRun; destination: 'other-run' | 'no-run'; block: Element; confirm: HTMLButtonElement; sent: readonly DashboardCommandRequest[] }): Promise<void> {
  const { run, destination, block, confirm, sent } = input;
  const other = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId !== run.runId);
  assert(other);
  const target = destination === 'other-run' ? `&run=${other.runId}` : '';
  await act(async () => {
    assert.deepEqual(window.history.state, { hrDashboardRouteCursor: 0,
      hrDashboardLaunchOwner: `${FIXTURE_DUO_KEYS.profileId}:${String(FIXTURE_DUO_KEYS.epoch)}` });
    window.history.pushState({ hrDashboardRouteCursor: 1 }, '', `/?day=${FIXTURE_DAY_WIRE.day}${target}&section=logs`);
    window.dispatchEvent(new PopStateEvent('popstate'));
    await new Promise(resolve => setTimeout(resolve, 20));
  });
  assert.equal(block.isConnected, false, 'the confirmation owner was unmounted by history navigation');
  assert.ok(document.querySelector('[role="dialog"]')?.textContent?.includes('Approve this identity'), 'exercise the retained confirmation');
  await act(async () => { confirm.click(); await new Promise(resolve => setTimeout(resolve, 20)); });
  assert.equal(sent.length, 0, 'a retained confirmation cannot dispatch after its Logs owner unmounted');
}

function assertGateAnswer(envelope: DashboardCommandRequest, run: QueueRun, oneClick: OneClickGate): void {
  assert.equal(envelope.family, 'gate');
  if (envelope.family === 'gate') assert.deepEqual(envelope.target, { runId: run.runId, gateId: 'identity-approval', expectedVersion: run.rowRevision });
  assert.deepEqual(envelope.family === 'gate' && envelope.type === 'answer-identity-gate' ? envelope.payload : undefined,
    { decision: 'approved', gateRef: oneClick.gateRef, optionRef: oneClick.options[0]?.ref });
}

function assertSampleRefusalToast(host: HTMLElement, bell: Element | null, previousCount: string | null | undefined): void {
  const message = 'Sample run: nothing runs';
  assert.deepEqual([...document.querySelectorAll('[data-slot="toast"]')].map(toast => toast.textContent), [message]);
  assert.ok(!host.querySelector('.dashboard-log-column')?.textContent?.includes(message), 'Logs does not retain the sample refusal');
  assert.ok(bell);
  assert.equal(bell.getAttribute('aria-label'), previousCount);
}

async function lagPanelBehindRow(subscriptions: readonly Parameters<DashboardClient['subscribeDay']>[0][], run: QueueRun, nextRevision: QueueRun['rowRevision']): Promise<void> {
  await act(async () => {
    subscriptions[0].onDay({ ...FIXTURE_DAY_WIRE, queueSurfaces: FIXTURE_DAY_WIRE.queueSurfaces.map(row =>
      row.runId === run.runId ? { ...row, rowRevision: nextRevision } : row) });
    await new Promise(resolve => setTimeout(resolve, 20));
  });
}

async function settleLaggingPanel(input: { catchesUp: boolean; markAhead: () => void; subscriptions: readonly Parameters<DashboardClient['subscribeDay']>[0][]; client: DashboardClient; run: QueueRun }): Promise<void> {
  const { catchesUp, markAhead, subscriptions, client, run } = input;
  if (catchesUp) {
    markAhead();
    const rows = subscriptions[0].rows; assert(rows);
    await act(async () => { await serveRunPanel(rows, client, run.runId); await new Promise(resolve => setTimeout(resolve, 20)); });
  } else {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  }
}

for (const destination of ['confirm', 'other-run', 'no-run', 'sample-refused'] as const) it(destination === 'sample-refused'
  ? 'shows a refused sample approval as one toast without a Logs badge or notification'
  : `keeps a Logs confirmation bound to its mounted run: ${destination}`, async () => {
  const run = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.openGateRun);
  assert(run);
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: 'http://fixture.test', fetchImpl: async (url, init) => app.request(url, init) });
  const sent: DashboardCommandRequest[] = [];
  const oneClick = IdentityGateDetailWireSchema.parse(FIXTURE_IDENTITY_GATE);
  const client: DashboardClient = { ...transport,
    runDetail: async (runId, signal) => ({ ...await transport.runDetail(runId, signal), captures: { state: 'absent', reason: 'not-captured' } }),
    runSection: async (runId, section, page) => runId === run.runId && section === 'identity-gate'
      ? RunDetailSectionResponseSchema.parse({ section, payload: { state: 'available', value: oneClick } }) : transport.runSection(runId, section, page),
    subscribeDay: (input: Parameters<typeof transport.subscribeDay>[0]) => { input.onDay(FIXTURE_DAY_WIRE); input.onState({ state: 'live' }); return streamingRunPanel(input, client); },
    executeCommand: async (raw: unknown) => {
      const request = DashboardCommandRequestSchema.parse(raw);
      sent.push(request);
      return destination === 'sample-refused' ? CommandResultSchema.parse({ state: 'rejected', commandId: request.commandId,
        code: 'SAMPLE_RUN_REFUSED', message: 'Sample run: nothing runs.' }) : transport.executeCommand(raw);
    } };
  const host = await mountRunLogs(client, run);
  const { block, approve } = gateConfirmButton(host);
  await act(async () => { approve.click(); await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.equal(sent.length, 0);
  const confirm = approvalDialogButton();
  if (destination === 'other-run' || destination === 'no-run') {
    await assertRetainedConfirmationInert({ run, destination, block, confirm, sent });
    return;
  }
  const bell = document.querySelector('button[aria-label^="Notifications,"]');
  const previousCount = bell?.getAttribute('aria-label');
  await act(async () => { confirm.click(); await new Promise(resolve => setTimeout(resolve, 20)); });
  assert.equal(sent.length, 1);
  assertGateAnswer(sent[0], run, oneClick);
  if (destination === 'sample-refused') assertSampleRefusalToast(host, bell, previousCount);
});

for (const catchesUp of [false, true]) it(`retains stale Logs while the streamed panel is behind the row and ${catchesUp ? 'loads once the stream catches up' : 'stays stale without a day refresh while it lags'}`, async () => {
  const run = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.openGateRun);
  assert(run);
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: 'http://fixture.test', fetchImpl: async (url, init) => app.request(url, init) });
  const subscriptions: Parameters<typeof transport.subscribeDay>[0][] = [];
  const sent: DashboardCommandRequest[] = [];
  let ahead = false;
  const nextRevision = RowRevisionSchema.parse(run.rowRevision + 1);
  const client: DashboardClient = { ...transport,
    runDetail: async (runId, signal) => ({ ...await transport.runDetail(runId, signal),
      rowRevision: ahead ? nextRevision : run.rowRevision, captures: { state: 'absent', reason: 'not-captured' } }),
    runSection: async (runId, section, page) => runId === run.runId && section === 'identity-gate'
      ? RunDetailSectionResponseSchema.parse({ section, payload: { state: 'available', value: {
        ...FIXTURE_IDENTITY_GATE, expectedVersion: ahead ? nextRevision : run.rowRevision,
        actions: FIXTURE_IDENTITY_GATE.actions.map(action => ({ ...action, expectedVersion: ahead ? nextRevision : run.rowRevision })),
      } } }) : transport.runSection(runId, section, page),
    subscribeDay: input => {
      subscriptions.push(input);
      if (subscriptions.length === 1) { input.onDay(FIXTURE_DAY_WIRE); input.onState({ state: 'live' }); }
      return streamingRunPanel(input, client);
    },
    executeCommand: async raw => { sent.push(DashboardCommandRequestSchema.parse(raw)); return transport.executeCommand(raw); },
  };
  const host = await mountRunLogs(client, run);
  const { block, approve } = gateConfirmButton(host);
  await lagPanelBehindRow(subscriptions, run, nextRevision);
  assert.equal(subscriptions.length, 1, 'a lagging panel asks for no day refresh');
  assert.equal(host.querySelector('form[aria-label="Is this the right person?"]') === block, true, 'the loaded Logs mount survives loading');
  assert.ok(spokenText(host.querySelector('.dashboard-log-column')).includes('Refreshing'));
  assert.equal(approve.disabled, true, 'stale authority cannot approve a gate');
  await act(async () => approve.click());
  assert.equal(sent.length, 0);

  await settleLaggingPanel({ catchesUp, markAhead: () => { ahead = true; }, subscriptions, client, run });
  const text = spokenText(host.querySelector('.dashboard-log-column'));
  assert.equal(subscriptions.length, 1, 'no day refresh starts');
  assert.equal(text.includes('Refreshing'), !catchesUp, text);
  assert.equal(approve.disabled, !catchesUp);
  assert.equal(sent.length, 0);
});

it.each(['logs', 'data'] as const)('keeps the selected %s view through a day reset while dropping the old actions', async view => {
  const run = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.openGateRun);
  assert(run);
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: 'http://fixture.test', fetchImpl: async (url, init) => app.request(url, init) });
  const subscriptions: Parameters<typeof transport.subscribeDay>[0][] = [];
  const client: DashboardClient = { ...transport,
    runDetail: async (runId, signal) => ({ ...await transport.runDetail(runId, signal), captures: { state: 'absent', reason: 'not-captured' } }),
    subscribeDay: input => {
      subscriptions.push(input);
      input.onDay(FIXTURE_DAY_WIRE);
      input.onState({ state: 'live' });
      return streamingRunPanel(input, client);
    } };
  const host = await mountRunLogs(client, run);
  const panel = () => host.querySelector('[aria-label="Selected run logs"]');
  const original = panel();
  assert(original);
  const { block } = gateConfirmButton(host);
  const toggle = () => panel()?.querySelector<HTMLButtonElement>('button[aria-label="View data"], button[aria-label="View logs"]');
  assert.equal(toggle()?.getAttribute('aria-label'), 'View data');
  if (view === 'data') await act(async () => toggle()?.click());
  assert.equal(original.querySelector('[aria-label="Run data"]') !== null, view === 'data');
  const [stream] = subscriptions;
  assert(stream);
  const { rows } = stream;
  assert(rows);
  await act(async () => {
    rows.reset();
    stream.onState({ state: 'connecting' });
  });
  assert.ok(panel() === original);
  assert.ok(original.querySelector('[aria-label="Loading logs"]'));
  assert.equal(block.isConnected, false);
  assert.ok(original.querySelector('button') === null);
  await act(async () => {
    await serveRunPanel(rows, client, run.runId);
    stream.onDay(FIXTURE_DAY_WIRE);
    stream.onState({ state: 'live' });
  });
  assert.ok(panel() === original);
  assert.equal(toggle()?.getAttribute('aria-label'), view === 'data' ? 'View logs' : 'View data');
  assert.equal(original.querySelector('[aria-label="Run data"]') !== null, view === 'data');
  assert.ok(gateConfirmButton(host).block !== block);
  assert.equal(subscriptions.length, 1);
});

it('opens the first day stream of a cold run link with that run and selects nothing after the day arrives', async () => {
  const run = FIXTURE_DAY_WIRE.queueSurfaces.find(row => row.runId === FIXTURE_IDS.openGateRun);
  assert(run);
  const { app } = createFixtureBff();
  const transport = createDashboardClient({ baseUrl: 'http://fixture.test', fetchImpl: async (url, init) => app.request(url, init) });
  const opened: (string | undefined)[] = [];
  const selected: (string | undefined)[] = [];
  const client: DashboardClient = { ...transport,
    subscribeDay: input => {
      opened.push(input.run);
      setTimeout(() => { input.onDay(FIXTURE_DAY_WIRE); input.onState({ state: 'live' }); }, 5);
      const stream = streamingRunPanel(input, client);
      return { select: next => { selected.push(next); stream.select(next); }, close: () => stream.close() };
    } };
  window.history.replaceState(null, '', `/?day=${FIXTURE_DAY_WIRE.day}&run=${run.runId}&section=logs`);
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root?.render(createElement(DashboardClientProvider, { client, children: createElement(DashboardApp, { workflowComposition: servedLogsComposition }) })));
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)); });
  const text = host.querySelector('.dashboard-log-column')?.textContent ?? '';
  assert.ok(text.includes('identity-review gate opened for candidate selection'), text);
  assert.deepEqual(opened, [run.runId], 'one stream, opened with the linked run');
  assert.deepEqual(selected.filter(next => next !== run.runId), [], 'the day naming the run changes no topic');
});

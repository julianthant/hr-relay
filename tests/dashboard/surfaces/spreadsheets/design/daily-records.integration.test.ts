// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { it, vi } from 'vitest';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { DashboardAccessContext } from "../../../../../src/dashboard/state/client-context-model.js";
import { createServedClock, ServedClockContext } from '../../../../../src/dashboard/state/served-clock.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import { DailyRecords } from '../../../../../src/dashboard/surfaces/spreadsheets/design/daily-records.js';
import type { DailyRecordsQuery, DailyRecordsWire } from '../../../../../src/models/dashboard/daily-records.js';
import type { DailyRecordsExportRequest } from '../../../../../src/dashboard/client/index.js';
import { dailyRecordsFixture, RECORD_DIGEST, RECORD_RUN, RECORD_WORKFLOW } from '../../../../support/fixtures/dashboard/daily-records-fixture.js';
import { SheetsV2 } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js';
import { sheetsStoryServer } from '../../../../support/fixtures/dashboard/spreadsheets-story-fixtures.js';

it('exposes Records alongside References and preserves the library search', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  try {
    const { client } = sheetsStoryServer();
    const served = { ...client, dailyRecords: async () => { throw new Error('Synthetic records failure'); } };
    await act(async () => root.render(createElement(DashboardClientProvider, { client: served, children: createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(SheetsV2))) })));
    await vi.waitFor(() => assert.ok(host.querySelector('input[aria-label="Search spreadsheets"]')));
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search spreadsheets"]');
    assert.ok(search);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'Onboarding');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const records = host.querySelector<HTMLInputElement>('input[type="radio"][value="records"]');
    assert.ok(records);
    await act(async () => { records.focus(); records.click(); });
    assert.equal(document.activeElement, records);
    assert.ok(host.querySelector('[aria-label="Daily records"]'));
    await vi.waitFor(() => assert.match(host.textContent ?? '', /Couldn't load records/u));
    assert.doesNotMatch(host.textContent ?? '', /0 distinct people/u);
    const references = host.querySelector<HTMLInputElement>('input[type="radio"][value="references"]');
    assert.ok(references);
    await act(async () => references.click());
    assert.equal(search.value, 'Onboarding');
    assert.equal(search.closest('[hidden]'), null);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('shows selection totals, expands evidence, opens Logs and binds paging and exports to the current selection', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const { client } = sheetsStoryServer();
  const later = Promise.withResolvers<DailyRecordsWire>();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => query.offset === 100 ? later.promise : dailyRecordsFixture(query));
  const exportDailyRecords = vi.fn(async (_request: DailyRecordsExportRequest) => ({ filename: 'fixture.xlsx', mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: new ArrayBuffer(1) }));
  const onOpenRun = vi.fn();
  const downloads = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

  async function click(button: Element | undefined | null) {
    assert.ok(button instanceof HTMLElement);
    await act(async () => button.click());
  }

  function button(label: string) {
    return [...host.querySelectorAll('button')].find(element => element.textContent?.trim() === label);
  }

  async function verifyWorkbookExports() {
    await click(button('Export workbook'));
    assert.equal(downloads.mock.calls.length, 1);
    assert.equal(exportDailyRecords.mock.calls[0]?.[0].scope, 'workbook');
    assert.equal(exportDailyRecords.mock.calls[0]?.[0].selection.selectionDigest, RECORD_DIGEST);
    await click(button('Export day'));
    await click(button('Export range'));
    assert.deepEqual(exportDailyRecords.mock.calls.map(([request]) => request.scope), ['workbook', 'day', 'range']);
  }

  async function verifyRangeExportAfterStalePage() {
    const oldPage = dailyRecords.mock.calls.find(([query]) => query.offset === 100)?.[0];
    assert.ok(oldPage);
    await act(async () => later.resolve(dailyRecordsFixture(oldPage)));
    assert.match(host.textContent ?? '', /1 record · 1 distinct person · 0 unidentified/u);
    assert.equal(dailyRecords.mock.calls.at(-1)?.[0].offset, undefined);
    const end = host.querySelectorAll<HTMLInputElement>('input[type="date"]')[1];
    assert.ok(end);
    const last = new Date(`${oldPage.from}T00:00:00Z`);
    last.setUTCDate(last.getUTCDate() + 1);
    const to = last.toISOString().slice(0, 10);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(end, to);
      end.dispatchEvent(new Event('input', { bubbles: true }));
      end.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await vi.waitFor(() => assert.equal(dailyRecords.mock.calls.at(-1)?.[0].to, to));
    assert.equal(button('Export day')?.getAttribute('aria-disabled'), 'true');
    await click(button('Export day'));
    await click(button('Export range'));
    assert.equal(exportDailyRecords.mock.calls.at(-1)?.[0].selection.to, to);
    assert.equal(exportDailyRecords.mock.calls.at(-1)?.[0].selection.from, oldPage.from);
  }

  async function verifyWorksheetFailureAndRetry() {
    dailyRecords.mockRejectedValueOnce(new Error('Synthetic worksheet failure'));
    await click(host.querySelector('[aria-label="Date range Daily worksheet"]'));
    await click(document.querySelector('[role="menuitemradio"][aria-label="12/20/2026"]'));
    await vi.waitFor(() => assert.equal(dailyRecords.mock.lastCall?.[0].from, '2026-12-20'));
    assert.equal(dailyRecords.mock.lastCall?.[0].to, '2026-12-20');
    assert.equal(dailyRecords.mock.lastCall?.[0].offset, undefined);
    assert.equal(dailyRecords.mock.lastCall?.[0].selectionDigest, undefined);
    await vi.waitFor(() => assert.match(host.textContent ?? '', /Couldn't load records/u));
    assert.doesNotMatch(host.textContent ?? '', /distinct (?:person|people)/u);
    assert.equal(button('Open Logs'), undefined);
    await click(button('Retry'));
    await vi.waitFor(() => assert.equal(host.querySelector('tbody td')?.textContent, '12/20/2026'));
  }

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:fixture', revokeObjectURL: () => undefined }));
  try {
    const served = { ...client, dailyRecords, exportDailyRecords };
    const clock = createServedClock('2026-12-21T20:00:00Z');
    const render = (access: 'installed' | 'sample') => act(async () => root.render(createElement(DashboardClientProvider, { client: served,
      children: createElement(ServedClockContext.Provider, { value: clock }, createElement(DashboardAccessContext.Provider, { value: access }, createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(DailyRecords, { onOpenRun }))))) })));
    await render('installed');
    await vi.waitFor(() => assert.match(host.textContent ?? '', /101 records · 1 distinct person · 2 unidentified/u));
    await click(button('Evidence · attempt 1'));
    assert.match(host.textContent ?? '', /Synthetic document/u);
    await click(button('Open Logs'));
    assert.deepEqual(onOpenRun.mock.calls[0], [RECORD_RUN, '2026-12-18']);
    await click([...host.querySelectorAll('button')].filter(element => element.textContent === 'Open Logs')[1]);
    assert.deepEqual(onOpenRun.mock.calls[1], [RECORD_RUN, '2026-12-20']);
    await click(host.querySelector('[aria-label="All workflows Workflow workbook"]'));
    await click(document.querySelector('[role="menuitemradio"][aria-label="Person Lookup"]'));
    await vi.waitFor(() => assert.equal(dailyRecords.mock.calls.at(-1)?.[0].workflow, RECORD_WORKFLOW));
    await vi.waitFor(() => assert.notEqual(button('Export workbook')?.getAttribute('aria-disabled'), 'true'));
    assert.ok(host.querySelector('[aria-label="12/21/2026 (1 retained run) Daily worksheet"]'));
    assert.match(host.textContent ?? '', /Identified · label unavailable/u);
    assert.match(host.textContent ?? '', /Identity restricted/u);
    await click(button('Evidence · attempt 100'));
    assert.equal(host.querySelector('dl dd:nth-of-type(3)')?.textContent, 'Identity restricted');
    await verifyWorkbookExports();
    const next = button('Next page');
    assert.ok(next);
    await act(async () => next.focus());
    await click(next);
    assert.equal(document.activeElement, next);
    assert.equal(dailyRecords.mock.calls.at(-1)?.[0].offset, 100);
    assert.equal(dailyRecords.mock.calls.at(-1)?.[0].selectionDigest, RECORD_DIGEST);
    assert.equal(button('Export workbook')?.getAttribute('aria-disabled'), 'true');
    assert.equal(button('Open Logs')?.getAttribute('aria-disabled'), 'true');
    assert.match(host.textContent ?? '', /Previous result/u);
    await click(button('Open Logs'));
    assert.equal(onOpenRun.mock.calls.length, 2);
    await click(button('Export workbook'));
    assert.equal(exportDailyRecords.mock.calls.length, 3);
    await click(host.querySelector('[aria-label="All outcomes Outcome"]'));
    await click(document.querySelector('[role="menuitemradio"][aria-label="failed"]'));
    await vi.waitFor(() => assert.match(host.textContent ?? '', /1 record · 1 distinct person · 0 unidentified/u));
    await verifyRangeExportAfterStalePage();
    const pendingDownload = Promise.withResolvers<Awaited<ReturnType<typeof exportDailyRecords>>>();
    exportDailyRecords.mockImplementationOnce(() => pendingDownload.promise);
    await click(button('Export range'));
    assert.match(host.textContent ?? '', /Preparing download/u);
    await render('sample');
    await act(async () => pendingDownload.resolve({
      filename: 'fixture.xlsx', mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: new ArrayBuffer(1),
    }));
    assert.equal(downloads.mock.calls.length, 4);
    await vi.waitFor(() => assert.match(host.textContent ?? '', /Sample dashboard is read-only/u));
    assert.equal(button('Export workbook')?.getAttribute('aria-disabled'), 'true');
    await click(button('Export workbook'));
    assert.equal(exportDailyRecords.mock.calls.length, 5);

    await verifyWorksheetFailureAndRetry();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    downloads.mockRestore();
    vi.unstubAllGlobals();
  }
});

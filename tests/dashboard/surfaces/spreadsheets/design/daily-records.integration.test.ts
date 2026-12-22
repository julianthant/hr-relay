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
import { dailyRecordsFixture, RECORD_DIGEST, RECORD_RUN, RECORD_WORKFLOW, RECORDS_STALE, RECORDS_UNREADABLE, RECORDS_UNREADABLE_RUN } from '../../../../support/fixtures/dashboard/daily-records-fixture.js';
import { SheetsV2 } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js';
import { sheetsStoryServer } from '../../../../support/fixtures/dashboard/spreadsheets-story-fixtures.js';

it('exposes Records alongside References and preserves the library search', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  try {
    const { client } = sheetsStoryServer();
    const served = { ...client, dailyRecords: async () => {
      throw new Error('Synthetic records failure');
    } };
    await act(async () => root.render(createElement(DashboardClientProvider, {
      client: served, children: createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(SheetsV2))),
    })));
    await vi.waitFor(() => assert.ok(host.querySelector('input[aria-label="Search spreadsheets"]')));
    const search = host.querySelector<HTMLInputElement>('input[aria-label="Search spreadsheets"]');
    assert.ok(search);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(search, 'Onboarding');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const records = host.querySelector<HTMLInputElement>('input[type="radio"][value="records"]');
    assert.ok(records);
    await act(async () => {
      records.focus();
      records.click();
    });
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
  const exportDailyRecords = vi.fn(async (_request: DailyRecordsExportRequest) => ({
    filename: 'fixture.xlsx', mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: new ArrayBuffer(1),
  }));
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
    await click(host.querySelector('[aria-label="Excel (.xlsx) Export format"]'));
    await click(document.querySelector('[role="menuitemradio"][aria-label="CSV"]'));
    await click(button('Export range'));
    assert.deepEqual(exportDailyRecords.mock.calls.map(([request]) => request.scope), ['workbook', 'day', 'range']);
    assert.deepEqual(exportDailyRecords.mock.calls.map(([request]) => request.format), ['xlsx', 'xlsx', 'csv']);
  }

  async function verifyRangeExportAfterStalePage() {
    const oldPage = dailyRecords.mock.calls.find(([query]) => query.offset === 100)?.[0];
    assert.ok(oldPage);
    await act(async () => later.resolve(dailyRecordsFixture(oldPage)));
    assert.match(host.textContent ?? '', /1 record · 1 distinct person/u);
    assert.equal(dailyRecords.mock.calls.at(-1)?.[0].offset, undefined);
    const start = host.querySelector<HTMLInputElement>('input[type="date"]');
    assert.ok(start);
    const last = new Date(`${oldPage.from}T00:00:00Z`);
    last.setUTCDate(last.getUTCDate() - 1);
    const from = last.toISOString().slice(0, 10);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(start, from);
      start.dispatchEvent(new Event('input', { bubbles: true }));
      start.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await vi.waitFor(() => assert.equal(dailyRecords.mock.calls.at(-1)?.[0].from, from));
    assert.equal(button('Export day')?.getAttribute('aria-disabled'), 'true');
    await click(button('Export day'));
    await click(button('Export range'));
    assert.equal(exportDailyRecords.mock.calls.at(-1)?.[0].selection.to, oldPage.from);
    assert.equal(exportDailyRecords.mock.calls.at(-1)?.[0].selection.from, from);
  }

  async function verifyWorksheetFailureAndRetry() {
    dailyRecords.mockRejectedValueOnce(new Error('Synthetic worksheet failure'));
    await click(host.querySelector('[aria-label="Date range Daily worksheet"]'));
    await click(document.querySelector('[role="menuitemradio"][aria-label="Dec 20"]'));
    await vi.waitFor(() => assert.equal(dailyRecords.mock.lastCall?.[0].from, '2026-12-20'));
    assert.equal(dailyRecords.mock.lastCall?.[0].to, '2026-12-20');
    assert.equal(dailyRecords.mock.lastCall?.[0].offset, undefined);
    assert.equal(dailyRecords.mock.lastCall?.[0].selectionDigest, undefined);
    await vi.waitFor(() => assert.match(host.textContent ?? '', /Couldn't load records/u));
    assert.doesNotMatch(host.textContent ?? '', /distinct (?:person|people)/u);
    assert.equal(button('Open Logs'), undefined);
    await click(button('Retry'));
    assert.equal(document.activeElement, host.querySelector('[aria-label="Daily records"]'));
    await vi.waitFor(() => assert.equal(host.querySelector('tbody td')?.textContent, '12/20/2026'));
  }

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:fixture', revokeObjectURL: () => undefined }));
  try {
    const served = { ...client, dailyRecords, exportDailyRecords };
    const clock = createServedClock('2026-12-21T20:00:00Z');
    const render = (access: 'installed' | 'sample') => act(async () => root.render(createElement(DashboardClientProvider, { client: served,
      children: createElement(ServedClockContext.Provider, { value: clock },
        createElement(DashboardAccessContext.Provider, { value: access },
          createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(DailyRecords, { onOpenRun }))))),
    })));
    await render('installed');
    await vi.waitFor(() => assert.match(host.textContent ?? '', /101 records · 2 distinct people/u));
    const labels = [...host.querySelectorAll('label')];
    assert.deepEqual(labels.map(label => label.textContent),
      ['Workflow workbook', 'Worksheet month', 'Daily worksheet', 'From (Pacific)', 'To (Pacific)', 'Result', 'Export format']);
    assert.ok(labels.every(label => label.classList.contains('ds-field-label') && label.control !== null));
    assert.equal(new Set(labels.map(label => label.className)).size, 1);
    assert.match(host.textContent ?? '', /97 identified · 1 unidentified · 1 restricted · 1 with older evidence · 1 with unverified identity/u);
    assert.match(host.textContent ?? '', /Position number 001234/u);
    assert.match(host.textContent ?? '', /Employment record number 02/u);
    assert.match(host.textContent ?? '', /Older evidence could not identify the person/u);
    assert.match(host.textContent ?? '', /Identity not verified by a lookup/u);
    const firstRows = [...host.querySelectorAll('tbody tr')].slice(0, 3).map(row => row.querySelector('button')?.textContent);
    assert.deepEqual(firstRows, ['Evidence · attempt 1', 'Evidence · attempt 3', 'Evidence · attempt 4']);
    await click(button('Evidence · attempt 1'));
    assert.equal(button('Evidence · attempt 1')?.getAttribute('aria-expanded'), 'true');
    assert.match(host.textContent ?? '', /Retry of run/u);
    assert.match(host.textContent ?? '', /Emergency Contact · page 1/u);
    await click(button('Open Logs'));
    assert.deepEqual(onOpenRun.mock.calls[0], [RECORD_RUN, '2026-12-18']);
    await click([...host.querySelectorAll('button')].filter(element => element.textContent === 'Open Logs')[1]);
    assert.deepEqual(onOpenRun.mock.calls[1], [RECORD_RUN, '2026-12-20']);
    await click(host.querySelector('[aria-label="All workflows Workflow workbook"]'));
    await click(document.querySelector('[role="menuitemradio"][aria-label="Person Lookup"]'));
    await vi.waitFor(() => assert.equal(dailyRecords.mock.calls.at(-1)?.[0].workflow, RECORD_WORKFLOW));
    await vi.waitFor(() => assert.notEqual(button('Export workbook')?.getAttribute('aria-disabled'), 'true'));
    assert.ok(host.querySelector('[aria-label="Dec 21 (1 retained run) Daily worksheet"]'));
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
    await click(host.querySelector('[aria-label="All results Result"]'));
    await click(document.querySelector('[role="menuitemradio"][aria-label="failed"]'));
    await vi.waitFor(() => assert.match(host.textContent ?? '', /1 record · 1 distinct person/u));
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

type RecordsCase = "loading" | "empty" | "no-match" | "unreadable" | "unreadable-run" | "paged" | "stale-page" | "stale-export" | "export-error" | "unreadable-export";
const recordsCases: Record<RecordsCase, RegExp> = {
  loading: /Loading records…/u,
  empty: /No retained records yet/u,
  "no-match": /No records match this selection/u,
  unreadable: new RegExp(`run ${RECORD_RUN} \\(${RECORD_WORKFLOW}\\).*Open that run’s Logs`, "u"),
  "unreadable-run": new RegExp(`run ${RECORD_RUN}\\. Open that run’s Logs`, "u"),
  paged: /101–101 of 101/u,
  "stale-page": /Records changed/u,
  "stale-export": /Records changed/u,
  "export-error": /Couldn't download records/u,
  "unreadable-export": new RegExp(`run ${RECORD_RUN} \\(${RECORD_WORKFLOW}\\).*Open that run’s Logs`, "u"),
};

function recordsCaseRead(state: RecordsCase, query: DailyRecordsQuery): Promise<DailyRecordsWire> {
  if (state === "loading") return new Promise<never>(() => {});
  if (state === "unreadable") throw RECORDS_UNREADABLE;
  if (state === "unreadable-run") throw RECORDS_UNREADABLE_RUN;
  if (state === "stale-page" && query.offset === 100) throw RECORDS_STALE;
  return Promise.resolve(dailyRecordsFixture(query, state === "empty" || state === "no-match" ? state : "records"));
}

it.each(Object.entries(recordsCases) as [RecordsCase, RegExp][])("presents the %s state without downloading stale or failed results", async (state, message) => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const { client } = sheetsStoryServer();
  const dailyRecords = vi.fn((query: DailyRecordsQuery) => recordsCaseRead(state, query));
  const exportDailyRecords = vi.fn(async () => {
    if (state === "stale-export") throw RECORDS_STALE;
    if (state === "unreadable-export") throw RECORDS_UNREADABLE;
    throw new Error("Synthetic person and job details must stay out of alerts");
  });
  const downloads = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  const clock = createServedClock('2026-12-22T07:30:00Z');
  const button = (label: string) => [...host.querySelectorAll('button')].find(element => element.textContent?.trim() === label);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  try {
    const served = { ...client, dailyRecords, exportDailyRecords };
    await act(async () => root.render(createElement(DashboardClientProvider, { client: served,
      children: createElement(ServedClockContext.Provider, { value: clock },
        createElement(DashboardAccessContext.Provider, { value: "installed" },
          createElement(TooltipProvider, null, createElement(DailyRecords)))),
    })));
    assert.equal(dailyRecords.mock.calls[0]?.[0].from, "2026-12-21");
    const paging = state === "paged" || state === "stale-page";
    if (state.includes("export") || paging) {
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="All workflows Workflow workbook"]')?.click());
      await act(async () => document.querySelector<HTMLElement>('[role="menuitemradio"][aria-label="Person Lookup"]')?.click());
      await vi.waitFor(() => assert.equal(button('Export day')?.getAttribute('aria-disabled'), 'false'));
      await act(async () => button(paging ? 'Next page' : 'Export day')?.click());
    }
    await vi.waitFor(() => assert.match(host.textContent ?? '', message));
    assert.doesNotMatch(host.querySelector('[role="alert"]')?.textContent ?? '', /Synthetic person|001234/u);
    assert.equal(downloads.mock.calls.length, 0);
    if (state === "paged") {
      assert.equal(host.querySelectorAll('tbody tr').length, 1);
      assert.equal(host.querySelector('tbody tr td:nth-child(3)')?.textContent, 'Unidentified');
      assert.equal(button('Next page')?.getAttribute('aria-disabled'), 'true');
      await act(async () => button('Previous page')?.click());
      assert.equal(dailyRecords.mock.lastCall?.[0].offset, 0);
      assert.equal(dailyRecords.mock.lastCall?.[0].selectionDigest, RECORD_DIGEST);
      assert.equal(host.querySelectorAll('tbody tr').length, 100);
    }
    if (state.startsWith("stale")) {
      assert.equal(button('Export day')?.getAttribute('aria-disabled'), 'true');
      await act(async () => button('Refresh selection')?.click());
      await vi.waitFor(() => assert.equal(button('Export day')?.getAttribute('aria-disabled'), 'false'));
      const query = dailyRecords.mock.lastCall?.[0];
      assert.equal(query?.workflow, RECORD_WORKFLOW);
      assert.equal(query?.offset, undefined);
      assert.equal(query?.selectionDigest, undefined);
      assert.equal(document.activeElement, host.querySelector('[aria-label="Daily records"]'));
    }
    if (state.startsWith("unreadable")) {
      const reads = dailyRecords.mock.calls.length;
      const retry = host.querySelector<HTMLButtonElement>('[role="alert"] button');
      assert.equal(retry?.textContent?.trim(), state === "unreadable-export" ? 'Refresh selection' : 'Retry');
      assert.equal(button('Open Logs'), undefined);
      if (state !== "unreadable-export") dailyRecords.mockImplementation(query => Promise.resolve(dailyRecordsFixture(query)));
      await act(async () => retry?.click());
      assert.equal(dailyRecords.mock.calls.length, reads + 1);
      assert.equal(document.activeElement, host.querySelector('[aria-label="Daily records"]'));
      await vi.waitFor(() => assert.equal(host.querySelector('[role="alert"]'), null));
      assert.match(host.textContent ?? '', /101 records/u);
    }
    if (state === "empty" || state === "no-match") {
      assert.equal(host.querySelector('table'), null);
      assert.equal(button('Export workbook')?.getAttribute('aria-disabled'), 'true');
      assert.doesNotMatch(host.textContent ?? '', state === "empty" ? recordsCases["no-match"] : recordsCases.empty);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
    downloads.mockRestore();
    vi.unstubAllGlobals();
  }
});

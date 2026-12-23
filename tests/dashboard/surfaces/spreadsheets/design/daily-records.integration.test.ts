// @vitest-environment jsdom
import assert from 'node:assert/strict';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { it, vi } from 'vitest';
import { ToastProvider, TooltipProvider } from '../../../../../src/dashboard/ds/ui.js';
import { DashboardAccessContext } from "../../../../../src/dashboard/state/client-context-model.js";
import { createServedClock, ServedClockContext } from '../../../../../src/dashboard/state/served-clock.js';
import { DashboardClientProvider } from '../../../../../src/dashboard/state/client-context.js';
import { runDisplayId } from "../../../../../src/dashboard/surfaces/shared/status/run-display-model.js";
import { DailyRecords } from '../../../../../src/dashboard/surfaces/spreadsheets/design/daily-records.js';
import type { DailyRecordsQuery, DailyRecordsWire } from '../../../../../src/models/dashboard/daily-records.js';
import type { DailyRecordsExportRequest } from '../../../../../src/dashboard/client/index.js';
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../../../src/models/dashboard/queue-fields.js";
import { DashboardClientError } from "../../../../../src/dashboard/client/errors.js";
import {
  dailyRecordsFixture, RECORDS_FUTURE, RECORD_DIGEST, RECORD_RUN, RECORD_WORKFLOW, RECORDS_STALE, RECORDS_UNREADABLE, RECORDS_UNREADABLE_RUN,
} from '../../../../support/fixtures/dashboard/daily-records-fixture.js';
import { SheetsV2 } from '../../../../../src/dashboard/surfaces/spreadsheets/design/sheets-v2.js';
import { sheetsStoryServer } from '../../../../support/fixtures/dashboard/spreadsheets-story-fixtures.js';
import { chooseRecordDates, chooseRecordFieldDay, typeRecordDate } from '../../../../support/helpers/dashboard/records-dates.js';

const scrolled = vi.fn<(label: string | null, options?: boolean | ScrollIntoViewOptions) => void>();

function setupRecordsDom() {
  scrolled.mockReset();
  Element.prototype.scrollIntoView = function scrollIntoView(options) {
    if (this.matches('section')) scrolled(this.getAttribute('aria-label'), options);
  };
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
}

async function exportItems(host: HTMLElement): Promise<HTMLElement[]> {
  const trigger = [...host.querySelectorAll('button')].find(element => element.textContent?.trim() === 'Export');
  if (trigger?.getAttribute('aria-expanded') !== 'true') await act(async () => trigger?.click());
  return [...document.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')];
}

async function exportDisabled(host: HTMLElement, index: number): Promise<boolean> {
  const disabled = (await exportItems(host))[index]?.getAttribute('aria-disabled') === 'true';
  await act(async () => [...host.querySelectorAll('button')].find(element => element.textContent?.trim() === 'Export')?.click());
  return disabled;
}

it('exposes Records alongside References and preserves the library search', async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  setupRecordsDom();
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
    assert.ok(!records.closest("fieldset")?.parentElement?.classList.contains("mb-3"));
    await act(async () => {
      records.focus();
      records.click();
    });
    assert.ok(document.activeElement === records);
    assert.ok(host.querySelector('[aria-label="Daily records"]'));
    await vi.waitFor(() => assert.match(host.textContent ?? '', /Couldn't load records/u));
    assert.doesNotMatch(host.textContent ?? '', /0 records/u);
    const references = host.querySelector<HTMLInputElement>('input[type="radio"][value="references"]');
    assert.ok(references);
    await act(async () => references.click());
    assert.equal(search.value, 'Onboarding');
    assert.ok(search.closest('[hidden]') === null);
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

  async function choosePreset(label: string) {
    await click(host.querySelector('button[aria-label$=" Dates"]'));
    await click(document.querySelector(`[role="menuitemradio"][aria-label="${label}"]`));
  }

  async function verifyWorkbookExports() {
    await click((await exportItems(host))[2]);
    assert.equal(downloads.mock.calls.length, 1);
    assert.equal(exportDailyRecords.mock.calls[0]?.[0].scope, 'workbook');
    assert.equal(exportDailyRecords.mock.calls[0]?.[0].selection.selectionDigest, RECORD_DIGEST);
    await click((await exportItems(host))[0]);
    await click((await exportItems(host))[1]);
    assert.deepEqual(exportDailyRecords.mock.calls.map(([request]) => request.scope), ['workbook', 'day', 'day']);
    assert.deepEqual(exportDailyRecords.mock.calls.map(([request]) => request.format), ['xlsx', 'xlsx', 'csv']);
  }

  async function verifyRangeExportAfterStalePage() {
    const oldPage = dailyRecords.mock.calls.find(([query]) => query.offset === 100)?.[0];
    assert.ok(oldPage);
    await act(async () => later.resolve(dailyRecordsFixture(oldPage)));
    assert.match(host.textContent ?? '', /1 record · 1 person/u);
    assert.equal(dailyRecords.mock.calls.at(-1)?.[0].offset, undefined);
    await choosePreset('Last 7 days');
    await vi.waitFor(() => assert.equal(dailyRecords.mock.calls.at(-1)?.[0].from, '2026-12-15'));
    await click((await exportItems(host))[0]);
    assert.equal(exportDailyRecords.mock.calls.at(-1)?.[0].scope, 'range');
    assert.equal(exportDailyRecords.mock.calls.at(-1)?.[0].selection.to, '2026-12-21');
    assert.equal(exportDailyRecords.mock.calls.at(-1)?.[0].selection.from, '2026-12-15');
  }

  async function verifyWorksheetFailureAndRetry() {
    dailyRecords.mockRejectedValueOnce(new Error('Synthetic worksheet failure'));
    await choosePreset('Yesterday');
    await vi.waitFor(() => assert.equal(dailyRecords.mock.lastCall?.[0].from, '2026-12-20'));
    assert.equal(dailyRecords.mock.lastCall?.[0].to, '2026-12-20');
    assert.equal(dailyRecords.mock.lastCall?.[0].offset, undefined);
    assert.equal(dailyRecords.mock.lastCall?.[0].selectionDigest, undefined);
    await vi.waitFor(() => assert.match(host.textContent ?? '', /Couldn't load records/u));
    assert.doesNotMatch(host.textContent ?? '', /\d+ records?/u);
    assert.ok(button('Open Logs') === undefined);
    await click(button('Retry'));
    assert.ok(document.activeElement === host.querySelector('[aria-label="Daily records"]'));
    await vi.waitFor(() => assert.ok(host.querySelector('tbody tr')));
  }

  async function verifyEvidence() {
    await click(button('4 not fully identified'));
    const exceptions = document.querySelector('[role="dialog"]')?.textContent ?? '';
    for (const label of ['Unidentified', 'Identity restricted', 'Not identified, older evidence', 'Identity not verified']) assert.ok(exceptions.includes(label));
    await click(button('4 not fully identified'));
    assert.match(host.textContent ?? '', /Position 001234/u);
    assert.match(host.textContent ?? '', /DoneAttempt 3/u);
    const names = [...host.querySelectorAll('tbody button[aria-expanded]')].map(control => control.getAttribute('aria-label'));
    assert.equal(new Set(names).size, 100);
    assert.match(host.textContent ?? '', /Employment record 02/u);
    assert.match(host.textContent ?? '', /Not identified, older evidence/u);
    assert.match(host.textContent ?? '', /Identity not verified/u);
    const evidence = host.querySelector('tbody button[aria-expanded]');
    await click(evidence);
    assert.equal(evidence?.getAttribute('aria-expanded'), 'true');
    assert.doesNotMatch(host.textContent ?? '', new RegExp(RECORD_RUN, 'u'));
    assert.ok(button('Copy run ID'));
    assert.match(host.textContent ?? '', /UCPath · Saved and verified/u);
    assert.match(host.textContent ?? '', /Emergency Contact · page 1/u);
    assert.match(host.querySelector('dl')?.textContent ?? '', /[AP]M Pacific/u);
    await click(button('Open Logs'));
    assert.deepEqual(onOpenRun.mock.calls[0], [RECORD_RUN, '2026-12-18']);
    await click(host.querySelectorAll('tbody button[aria-expanded="false"]')[0]);
    await click([...host.querySelectorAll('button')].filter(element => element.textContent === 'Open Logs')[1]);
    assert.deepEqual(onOpenRun.mock.calls[1], [RECORD_RUN, '2026-12-20']);
  }

  async function verifySelectedWorkflow() {
    await click(host.querySelector('[aria-label="All workflows Workflow"]'));
    await click(document.querySelector('[role="menuitemradio"][aria-label="Person Lookup"]'));
    await vi.waitFor(() => assert.equal(dailyRecords.mock.calls.at(-1)?.[0].workflow, RECORD_WORKFLOW));
    assert.match(host.textContent ?? '', /Identified, name unavailable/u);
    assert.match(host.textContent ?? '', /Identity restricted/u);
    await click(host.querySelector('[aria-label^="Show evidence for Identity restricted"]'));
    assert.ok([...host.querySelectorAll('dl dd')].some(value => value.textContent === 'Identity restricted'));
  }

  setupRecordsDom();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:fixture', revokeObjectURL: () => undefined }));
  try {
    const served = { ...client, dailyRecords, exportDailyRecords };
    const clock = createServedClock('2026-12-21T20:00:00Z');
    const render = (access: 'installed' | 'sample' | 'unavailable') => act(async () => root.render(createElement(DashboardClientProvider, { client: served,
      children: createElement(ServedClockContext.Provider, { value: clock },
        createElement(DashboardAccessContext.Provider, { value: access },
          createElement(ToastProvider, null, createElement(TooltipProvider, null, createElement(DailyRecords, { onOpenRun }))))),
    })));
    await render('installed');
    await vi.waitFor(() => assert.match(host.textContent ?? '', /101 records · 2 people/u));
    await verifyEvidence();
    await verifySelectedWorkflow();
    await verifyWorkbookExports();
    const next = button('Next');
    assert.ok(next);
    await act(async () => next.focus());
    await click(next);
    assert.ok(document.activeElement === next);
    assert.equal(dailyRecords.mock.calls.at(-1)?.[0].offset, 100);
    assert.equal(dailyRecords.mock.calls.at(-1)?.[0].selectionDigest, RECORD_DIGEST);
    const stale = await exportItems(host);
    assert.equal(stale.length, 4);
    assert.ok(stale.every(item => item.getAttribute('aria-disabled') === 'true'));
    await click(stale[2]);
    assert.equal(exportDailyRecords.mock.calls.length, 3);
    await click(button('Export'));
    assert.equal(button('Open Logs')?.getAttribute('aria-disabled'), 'true');
    assert.match(host.textContent ?? '', /Previous result/u);
    await click(button('Open Logs'));
    assert.equal(onOpenRun.mock.calls.length, 2);
    await click(host.querySelector('[aria-label="All results Result"]'));
    await click(document.querySelector('[role="menuitemradio"][aria-label="Failed"]'));
    await vi.waitFor(() => assert.match(host.textContent ?? '', /1 record · 1 person/u));
    await verifyRangeExportAfterStalePage();
    const pendingDownload = Promise.withResolvers<Awaited<ReturnType<typeof exportDailyRecords>>>();
    exportDailyRecords.mockImplementationOnce(() => pendingDownload.promise);
    await click((await exportItems(host))[0]);
    assert.match(host.textContent ?? '', /Preparing download/u);
    await render('sample');
    await act(async () => pendingDownload.resolve({
      filename: 'fixture.xlsx', mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes: new ArrayBuffer(1),
    }));
    assert.equal(downloads.mock.calls.length, 4);
    assert.equal((await exportItems(host)).length, 0);
    assert.ok(button('Export')?.disabled);
    assert.equal(button('Export')?.closest('[title]') === null, true);
    assert.equal(exportDailyRecords.mock.calls.length, 5);
    await render('unavailable');
    assert.ok(button('Export')?.disabled);
    assert.equal(button('Export')?.closest<HTMLElement>('[title]')?.title, 'Dashboard environment is unavailable.');

    await verifyWorksheetFailureAndRetry();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    downloads.mockRestore();
    vi.unstubAllGlobals();
  }
});

type RecordsCase = "loading" | "empty" | "no-match" | "unreadable" | "unreadable-run" | "paged" | "stale-page" | "stale-export" | "export-error" | "unreadable-export";
const shortRun = runDisplayId(RECORD_RUN, "");
const recordsCases: Record<RecordsCase, RegExp> = {
  loading: /Loading records…/u,
  empty: /No retained records yet/u,
  "no-match": /No records match this selection/u,
  unreadable: new RegExp(`run ${shortRun} \\(Person Lookup\\).*Open that run’s Logs`, "u"),
  "unreadable-run": new RegExp(`run ${shortRun}\\. Open that run’s Logs`, "u"),
  paged: /101–101 of 101/u,
  "stale-page": /Records changed/u,
  "stale-export": /Records changed/u,
  "export-error": /Couldn't download records/u,
  "unreadable-export": new RegExp(`run ${shortRun} \\(Person Lookup\\).*Open that run’s Logs`, "u"),
};

function recordsCaseRead(state: RecordsCase, query: DailyRecordsQuery): Promise<DailyRecordsWire> {
  if (state === "loading") return new Promise<never>(() => {});
  if (state === "unreadable" && query.workflow !== undefined) throw RECORDS_UNREADABLE;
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
  async function verifyPageState() {
    if (state === "paged") {
      assert.equal(host.querySelectorAll('tbody button[aria-expanded]').length, 1);
      assert.equal(host.querySelector('tbody tr td:nth-child(2)')?.textContent, 'Unidentified');
      assert.equal(button('Next')?.getAttribute('aria-disabled'), 'true');
      assert.deepEqual(scrolled.mock.calls, [['Daily records', { block: 'start', behavior: 'instant' }]]);
      await act(async () => button('Previous')?.click());
      assert.equal(scrolled.mock.calls.length, 2);
      assert.equal(dailyRecords.mock.lastCall?.[0].offset, 0);
      assert.equal(dailyRecords.mock.lastCall?.[0].selectionDigest, RECORD_DIGEST);
      assert.equal(host.querySelectorAll('tbody button[aria-expanded]').length, 100);
    }
  }

  async function verifyStaleState() {
    if (state.startsWith("stale")) {
      assert.deepEqual(scrolled.mock.calls.map(([label]) => label), state === "stale-page" ? ['Daily records'] : []);
      assert.equal(await exportDisabled(host, 0), true);
      await act(async () => button('Refresh selection')?.click());
      assert.ok(document.activeElement === host.querySelector('[aria-label="Daily records"]'));
      assert.equal(await exportDisabled(host, 0), false);
      const query = dailyRecords.mock.lastCall?.[0];
      assert.equal(query?.workflow, RECORD_WORKFLOW);
      assert.equal(query?.offset, undefined);
      assert.equal(query?.selectionDigest, undefined);
    }
  }

  async function verifyUnreadableState() {
    if (state.startsWith("unreadable")) {
      const reads = dailyRecords.mock.calls.length;
      assert.doesNotMatch(host.querySelector('[role="alert"]')?.textContent ?? '', new RegExp(RECORD_RUN, 'u'));
      const retry = host.querySelector<HTMLButtonElement>('[role="alert"] button');
      assert.equal(retry?.textContent?.trim(), state === "unreadable-export" ? 'Refresh selection' : 'Retry');
      assert.ok(button('Open Logs') === undefined);
      if (state !== "unreadable-export") dailyRecords.mockImplementation(query => Promise.resolve(dailyRecordsFixture(query)));
      await act(async () => retry?.click());
      assert.equal(dailyRecords.mock.calls.length, reads + 1);
      assert.ok(document.activeElement === host.querySelector('[aria-label="Daily records"]'));
      await vi.waitFor(() => assert.ok(host.querySelector('[role="alert"]') === null));
      assert.match(host.textContent ?? '', /101 records/u);
    }
  }

  async function verifyEmptyState() {
    if (state === "empty" || state === "no-match") {
      assert.ok(host.querySelector('table') === null);
      const files = (await exportItems(host)).filter(item => /Excel|CSV/u.test(item.textContent ?? ''));
      assert.equal(files.length, state === "empty" ? 0 : 4);
      if (state === "no-match") assert.equal(await exportDisabled(host, 2), false);
      assert.doesNotMatch(host.textContent ?? '', state === "empty" ? recordsCases["no-match"] : recordsCases.empty);
    }
  }

  setupRecordsDom();
  try {
    const served = { ...client, dailyRecords, exportDailyRecords };
    await act(async () => root.render(createElement(DashboardClientProvider, { client: served,
      children: createElement(ServedClockContext.Provider, { value: clock },
        createElement(DashboardAccessContext.Provider, { value: "installed" },
          createElement(TooltipProvider, null, createElement(DailyRecords)))),
    })));
    assert.equal(dailyRecords.mock.calls[0]?.[0].from, "2026-12-21");
    const paging = state === "paged" || state === "stale-page";
    const chooseWorkflow = ["unreadable", "no-match"].includes(state) || state.includes("export") || paging;
    if (chooseWorkflow) {
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="All workflows Workflow"]')?.click());
      await act(async () => document.querySelector<HTMLElement>('[role="menuitemradio"][aria-label="Person Lookup"]')?.click());
    }
    if (state.includes("export") || paging) {
      assert.equal(await exportDisabled(host, 0), false);
      if (paging) await act(async () => button('Next')?.click());
      else await act(async () => (await exportItems(host))[0]?.click());
    }
    await vi.waitFor(() => assert.match(host.textContent ?? '', message));
    assert.doesNotMatch(host.querySelector('[role="alert"]')?.textContent ?? '', /Synthetic person|001234/u);
    assert.equal(downloads.mock.calls.length, 0);
    assert.equal(host.querySelector('[aria-label="Loading records"]') === null, state !== "loading");
    await verifyPageState();
    await verifyStaleState();
    await verifyUnreadableState();
    await verifyEmptyState();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    downloads.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("offers workbook export when a result filter hides a populated date", async () => {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const { client } = sheetsStoryServer();
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => dailyRecordsFixture(query, query.outcome ? "no-match" : "records"));
  const exportDailyRecords = vi.fn(async (_request: DailyRecordsExportRequest) => {
    throw new DashboardClientError({
      kind: "http", code: "SECTION_UNAVAILABLE", status: 409, message: "No retained daily records match this selection.",
    });
  });
  setupRecordsDom();
  try {
    const served = { ...client, dailyRecords, exportDailyRecords };
    const clock = createServedClock('2026-12-21T20:00:00Z');
    await act(async () => root.render(createElement(DashboardClientProvider, { client: served,
      children: createElement(ServedClockContext.Provider, { value: clock }, createElement(TooltipProvider, null, createElement(DailyRecords))),
    })));
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="All workflows Workflow"]')?.click());
    await act(async () => document.querySelector<HTMLElement>('[role="menuitemradio"][aria-label="Person Lookup"]')?.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="All results Result"]')?.click());
    await act(async () => document.querySelector<HTMLElement>('[role="menuitemradio"][aria-label="Failed"]')?.click());
    assert.match(host.textContent ?? '', /No records match this selection/u);
    const items = await exportItems(host);
    assert.deepEqual(items.map(item => item.getAttribute('aria-disabled') === 'true'), [true, true, false, false]);
    await act(async () => items[0]?.click());
    assert.equal(exportDailyRecords.mock.calls.length, 0);
    await act(async () => items[2]?.click());
    assert.equal(exportDailyRecords.mock.lastCall?.[0].scope, 'workbook');
    assert.equal(exportDailyRecords.mock.lastCall?.[0].selection.selectionDigest, RECORD_DIGEST);
    assert.match(host.textContent ?? '', /No retained daily records match this selection./u);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it("uses the unavailable label for a row whose workflow is missing from the served month list", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const { client } = sheetsStoryServer();
  const dailyRecords = async (query: DailyRecordsQuery) => ({ ...dailyRecordsFixture(query), workflows: [] });
  const clock = createServedClock("2026-11-30T20:00:00Z");
  setupRecordsDom();
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client: { ...client, dailyRecords },
      children: createElement(ServedClockContext.Provider, { value: clock }, createElement(TooltipProvider, null, createElement(DailyRecords))),
    })));
    const firstRow = host.querySelector("tbody button[aria-expanded]")?.closest("tr");
    assert.equal(firstRow?.querySelectorAll("td")[2]?.textContent, UNAVAILABLE_WORKFLOW_LABEL);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

const datesStatus = (host: HTMLElement) => host.querySelector('.records-choices > [role="status"]:not(.sr-only)')?.textContent;

async function withServerDay(clockDay: string, firstServerDay: string, run: (page: {
  host: HTMLElement; reads: () => string[]; server: (day: string, broken?: boolean) => void; press: () => Promise<void>;
}) => Promise<void>) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const { client } = sheetsStoryServer();
  let serverDay = firstServerDay;
  let failing = false;
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => {
    if (query.to > serverDay) throw RECORDS_FUTURE;
    if (failing && query.to === serverDay) throw new Error("read failed");
    const fixture = dailyRecordsFixture(query);
    return { ...fixture, coverage: { ...fixture.coverage, firstDay: "2026-12-01" }, today: serverDay };
  });
  const clock = createServedClock(`${clockDay}T20:00:00Z`);
  setupRecordsDom();
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client: { ...client, dailyRecords },
      children: createElement(ServedClockContext.Provider, { value: clock }, createElement(TooltipProvider, null, createElement(DailyRecords))),
    })));
    await run({
      host,
      reads: () => dailyRecords.mock.calls.map(([query]) => `${query.from}..${query.to}`),
      server: (day, broken = false) => {
        serverDay = day;
        failing = broken;
      },
      press: () => chooseRecordDates(host, "Today"),
    });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
}

const alertText = (host: HTMLElement) => host.querySelector('[role="alert"]')?.textContent;

it.each(["2026-12-20", "2026-12-19"])("reaches the server's day in one press when the clock stopped on %s", clockDay =>
  withServerDay(clockDay, clockDay, async ({ host, reads, server, press }) => {
    server("2026-12-21");
    await press();
    assert.deepEqual(reads(), [`${clockDay}..${clockDay}`, `${clockDay}..${clockDay}`, "2026-12-21..2026-12-21"]);
    await press();
    assert.deepEqual(reads().slice(3), ["2026-12-21..2026-12-21"]);
    assert.ok(alertText(host) === undefined);
  }));

it("reaches the server's day in one press when the clock is behind", () =>
  withServerDay("2026-12-20", "2026-12-21", async ({ host, reads, press }) => {
    await press();
    assert.deepEqual(reads(), ["2026-12-20..2026-12-20", "2026-12-21..2026-12-21"]);
    assert.ok(alertText(host) === undefined);
  }));

it("moves the default day and Today back to the server's day when the clock is ahead", () =>
  withServerDay("2026-12-22", "2026-12-21", async ({ host, reads, press }) => {
    assert.deepEqual(reads(), ["2026-12-22..2026-12-22", "2026-12-21..2026-12-21"]);
    await press();
    assert.deepEqual(reads().slice(2), ["2026-12-21..2026-12-21"]);
    assert.ok(alertText(host) === undefined);
  }));

it("shows the normal failure when the follow-up read fails", () =>
  withServerDay("2026-12-20", "2026-12-20", async ({ host, reads, server, press }) => {
    server("2026-12-21", true);
    await press();
    assert.deepEqual(reads(), ["2026-12-20..2026-12-20", "2026-12-20..2026-12-20", "2026-12-21..2026-12-21"]);
    assert.match(alertText(host) ?? "", /^Couldn't load records\./u);
  }));

it("offers the shortcuts and Custom date as plain rows with a check on the present one", () =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host }) => {
    await act(async () => host.querySelector<HTMLElement>('button[aria-label$=" Dates"]')?.click());
    const rows = [...document.querySelectorAll<HTMLElement>('[role="menu"][aria-label="Dates"] [role="menuitemradio"]')];
    assert.deepEqual(rows.map(row => row.getAttribute("aria-label")), ["Today", "Yesterday", "Last 7 days", "Last 30 days", "This month", "Custom date"]);
    assert.deepEqual(rows.filter(row => row.getAttribute("aria-checked") === "true").map(row => row.getAttribute("aria-label")), ["Today"]);
    assert.equal(document.querySelectorAll('[role="grid"]').length, 0);
    assert.ok(host.querySelector('[role="group"][aria-label="Custom dates"]') === null);
  }));

it("opens Start and End on the shown range and reads again when a day changes", () =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads }) => {
    await chooseRecordDates(host, "Last 7 days");
    await chooseRecordDates(host, "Custom date");
    assert.deepEqual(reads().slice(1), ["2026-12-15..2026-12-21"]);
    assert.equal(host.querySelector('button[aria-label$=" Dates"]')?.textContent, "Custom date");
    const fields = host.querySelector('[role="group"][aria-label="Custom dates"]');
    assert.deepEqual([...fields?.querySelectorAll(".ds-date-label") ?? []].map(label => label.textContent), ["Start", "End"]);
    assert.equal(fields?.querySelectorAll('[role="spinbutton"]').length, 6);
    await chooseRecordFieldDay(host, "from", "December 14");
    assert.equal(document.querySelectorAll('[role="grid"]').length, 0);
    assert.deepEqual(reads().slice(2), ["2026-12-14..2026-12-21"]);
    assert.equal(datesStatus(host), undefined);
  }));

it("keeps the last result and names its dates when End is before Start", () =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads }) => {
    await chooseRecordDates(host, "Last 7 days");
    await chooseRecordDates(host, "Custom date");
    await chooseRecordFieldDay(host, "to", "December 10");
    assert.equal(reads().length, 2);
    assert.equal(datesStatus(host), "Select up to 31 consecutive days in order. Showing Dec 15 – 21, 2026.");
    await chooseRecordFieldDay(host, "to", "December 18");
    assert.deepEqual(reads().slice(2), ["2026-12-15..2026-12-18"]);
    assert.equal(datesStatus(host), undefined);
  }));

it("turns off the days after the server's day in a field's month", () =>
  withServerDay("2026-12-22", "2026-12-21", async ({ host }) => {
    await chooseRecordDates(host, "Custom date");
    await act(async () => host.querySelector<HTMLElement>('[role="group"][aria-label="Custom dates"] button')?.click());
    const off = (day: number) => document.querySelector(`[role="button"][aria-label*="December ${day}, 2026"]`)?.getAttribute("aria-disabled");
    assert.deepEqual([1, 21, 22].map(off), [null, null, "true"]);
    assert.deepEqual([...document.querySelectorAll('[role="grid"] thead th')].map(cell => cell.textContent), ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"]);
  }));

it("keeps the last result under one line when a custom range is longer than 31 days", () =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads }) => {
    await chooseRecordDates(host, "Custom date");
    await act(async () => host.querySelector<HTMLElement>('[role="group"][aria-label="Custom dates"] button')?.click());
    await act(async () => document.querySelector<HTMLElement>('button[aria-label="Previous month"]')?.click());
    await act(async () => document.querySelector<HTMLElement>('[role="button"][aria-label*="November 10, 2026"]')?.click());
    assert.equal(datesStatus(host), "Select up to 31 consecutive days in order. Showing Today.");
    assert.deepEqual(reads(), ["2026-12-21..2026-12-21"]);
  }));

it.each([
  ["reads once when a typed Start day is finished", 1, ["1", "8"], ["2026-12-18..2026-12-21"], undefined],
  ["asks for a four-digit year without reading", 5, ["2", "6"], [], "Enter a four-digit year. Showing Dec 15 – 21, 2026."],
  ["asks for both dates without reading when one is cleared", 1, ["Backspace", "Backspace"], [], "Choose both dates. Showing Dec 15 – 21, 2026."],
] as const)("%s", (_title, part, keys, read, line) =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads }) => {
    await chooseRecordDates(host, "Last 7 days");
    await chooseRecordDates(host, "Custom date");
    await typeRecordDate(host, part, keys);
    assert.deepEqual(reads().slice(2), read);
    assert.equal(datesStatus(host), line);
  }));

it("accepts a Start before the first record and lets End change after Last 30 days", () =>
  withServerDay("2026-12-21", "2026-12-21", async ({ host, reads }) => {
    await chooseRecordDates(host, "Last 30 days");
    await chooseRecordDates(host, "Custom date");
    assert.equal(datesStatus(host), undefined);
    await chooseRecordFieldDay(host, "to", "December 20");
    assert.deepEqual(reads().slice(2), ["2026-11-22..2026-12-20"]);
    assert.equal(datesStatus(host), undefined);
  }));

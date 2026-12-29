// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import type { DailyRecordsExportRequest } from "../../../../../src/dashboard/client/index.js";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { DashboardAccessContext } from "../../../../../src/dashboard/state/client-context-model.js";
import { DashboardClientProvider } from "../../../../../src/dashboard/state/client-context.js";
import { createServedClock, ServedClockContext } from "../../../../../src/dashboard/state/served-clock.js";
import { DailyRecords } from "../../../../../src/dashboard/surfaces/spreadsheets/design/daily-records.js";
import type { DailyRecordsQuery, DailyRecordsWire } from "../../../../../src/models/dashboard/daily-records.js";
import { dailyRecordsFixture, RECORD_DIGEST } from "../../../../support/fixtures/dashboard/daily-records-fixture.js";
import { peopleRecordsFixture } from "../../../../support/fixtures/dashboard/daily-records-people-fixture.js";
import { sheetsStoryServer } from "../../../../support/fixtures/dashboard/spreadsheets-story-fixtures.js";
import { checkedChoices, chooseRecordFilter, filterChoices, filterLabel, toggleRecordFilter } from "../../../../support/helpers/dashboard/records-filters.js";
import { stubRecordsDom } from "../../../../support/helpers/dashboard/records-server-day.js";

const heads = (host: HTMLElement) => [...host.querySelectorAll("thead th")].map(cell => cell.textContent);
const sorts = (host: HTMLElement) => [...host.querySelectorAll("thead th[aria-sort]")].map(cell => `${cell.textContent} ${cell.getAttribute("aria-sort")}`);
const sortButton = (host: HTMLElement, label: string) => {
  const button = [...host.querySelectorAll<HTMLElement>("thead th[aria-sort] button")].find(element => element.textContent === label);
  assert.ok(button, `the ${label} header does not sort`);
  return button;
};
const button = (host: HTMLElement, label: string) => {
  const found = [...host.querySelectorAll("button")].find(element => element.textContent?.trim() === label);
  assert.ok(found, `there is no ${label} button`);
  return found;
};
const exportItems = () => [...document.querySelectorAll<HTMLElement>('[role="menu"][aria-label="Export records"] [role="menuitem"]')];

type Read = (query: DailyRecordsQuery) => DailyRecordsWire | Promise<DailyRecordsWire>;

async function withRecords(read: Read, run: (page: {
  host: HTMLElement; last: () => DailyRecordsQuery; reads: () => number; exported: DailyRecordsExportRequest[]; answerWith: (next: Read) => void;
}) => Promise<void>) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const exported: DailyRecordsExportRequest[] = [];
  let answer = read;
  const dailyRecords = vi.fn(async (query: DailyRecordsQuery) => answer(query));
  const client = { ...sheetsStoryServer().client, dailyRecords, exportDailyRecords: async (request: DailyRecordsExportRequest) => {
    exported.push(request);
    throw new Error("Synthetic download refusal");
  } };
  stubRecordsDom();
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client,
      children: createElement(ServedClockContext.Provider, { value: createServedClock("2026-12-21T20:00:00Z") },
        createElement(DashboardAccessContext.Provider, { value: "installed" }, createElement(TooltipProvider, null, createElement(DailyRecords)))),
    })));
    await vi.waitFor(() => assert.ok(host.querySelector('[aria-label="Daily record worksheet"]')));
    await run({ host, exported, reads: () => dailyRecords.mock.calls.length, answerWith: next => { answer = next; },
      last: () => {
        const query = dailyRecords.mock.lastCall?.[0];
        assert.ok(query, "nothing was read");
        return query;
      } });
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
}

it("keeps the Workflow filter open while several are checked and hides the column only for one", () =>
  withRecords(peopleRecordsFixture, async ({ host, last }) => {
    await toggleRecordFilter(host, "Workflow", "Work-Study");
    assert.deepEqual([last().workflow, last().workflowIds], ["work-study", undefined]);
    assert.equal(filterLabel(host, "Workflow"), "Work-Study Workflow");
    assert.deepEqual(heads(host), ["Evidence", "Person", "Result", "Time"]);
    assert.equal(filterChoices("Workflow").length, 4);

    await toggleRecordFilter(host, "Workflow", "Person Lookup");
    assert.deepEqual([last().workflow, last().workflowIds], [undefined, ["person-lookup", "work-study"]]);
    assert.equal(filterLabel(host, "Workflow"), "2 workflows Workflow");
    assert.deepEqual(checkedChoices("Workflow"), ["Person Lookup", "Work-Study"]);
    assert.deepEqual(heads(host), ["Evidence", "Person", "Workflow", "Result", "Time"]);

    await toggleRecordFilter(host, "Workflow", "Work-Study");
    assert.deepEqual([last().workflow, last().workflowIds], ["person-lookup", undefined]);
    assert.deepEqual(heads(host), ["Evidence", "Person", "Result", "Time"]);

    await toggleRecordFilter(host, "Workflow", "All workflows");
    assert.deepEqual([last().workflow, last().workflowIds], [undefined, undefined]);
    assert.deepEqual(checkedChoices("Workflow"), ["All workflows"]);
    assert.equal(filterLabel(host, "Workflow"), "All workflows Workflow");
  }));

it("asks which of the checked workflows to export and keeps the checked results in the download", () =>
  withRecords(peopleRecordsFixture, async ({ host, last, exported }) => {
    await toggleRecordFilter(host, "Result", "Pending");
    await chooseRecordFilter(host, "Result", "Done");
    assert.deepEqual([last().outcome, last().outcomes], [undefined, ["completed", "pending"]]);
    assert.equal(filterLabel(host, "Result"), "2 results Result");
    await toggleRecordFilter(host, "Workflow", "Separations");
    await chooseRecordFilter(host, "Workflow", "Person Lookup");
    await act(async () => button(host, "Export").click());
    assert.deepEqual(exportItems().map(item => item.textContent), ["Person Lookup", "Separations"]);
    assert.equal(exported.length, 0);

    await act(async () => exportItems()[0]?.click());
    assert.deepEqual([last().workflow, last().workflowIds, last().outcomes], ["person-lookup", undefined, ["completed", "pending"]]);
    const menu = document.querySelector('[role="menu"][aria-label="Export records"]')?.textContent ?? "";
    assert.match(menu, /Done and Pending only/u);
    await act(async () => exportItems()[0]?.click());
    assert.equal(exported.length, 1);
    const selection = exported[0]?.selection;
    assert.deepEqual([selection?.workflow, selection?.outcome, selection?.outcomes, selection?.selectionDigest],
      ["person-lookup", undefined, ["completed", "pending"], RECORD_DIGEST]);
  }));

it("sorts from each column name, shows the direction and returns to newest first without a sort", () =>
  withRecords(peopleRecordsFixture, async ({ host, last }) => {
    assert.deepEqual(sorts(host), ["Person none", "Workflow none", "Result none", "Time descending"]);
    const steps = [
      ["Person", "person-asc"], ["Person", "person-desc"], ["Workflow", "workflow-asc"], ["Workflow", "workflow-desc"],
      ["Result", "result-asc"], ["Result", "result-desc"], ["Time", undefined], ["Time", "time-asc"], ["Time", undefined],
    ] as const;
    for (const [label, sort] of steps) {
      await act(async () => sortButton(host, label).click());
      assert.equal(last().sort, sort);
      const [by = "time", way = "desc"] = sort?.split("-") ?? [];
      const active = sorts(host).filter(entry => !entry.endsWith(" none"));
      assert.deepEqual(active.map(entry => entry.toLowerCase()), [`${by} ${way}ending`]);
    }
  }));

it("drops a workflow sort when one workflow leaves no Workflow column", () =>
  withRecords(peopleRecordsFixture, async ({ host, last }) => {
    await act(async () => sortButton(host, "Workflow").click());
    assert.equal(last().sort, "workflow-asc");
    await chooseRecordFilter(host, "Workflow", "Separations");
    assert.deepEqual([last().workflow, last().sort], ["separations", undefined]);
    assert.deepEqual(sorts(host), ["Person none", "Result none", "Time descending"]);
  }));

it("keeps the rows, the open row and the focus while a second page is sorted from the start", () =>
  withRecords(query => dailyRecordsFixture(query), async ({ host, last, reads, answerWith }) => {
    await act(async () => button(host, "Next").click());
    await act(async () => host.querySelector<HTMLElement>("tbody button[aria-expanded]")?.click());
    const info = host.querySelector<HTMLElement>('thead button[aria-label="4 not fully identified"]');
    assert.ok(info && !sortButton(host, "Person").contains(info));
    await act(async () => info.click());
    assert.equal(reads(), 2);
    await act(async () => info.click());

    const answer = Promise.withResolvers<void>();
    answerWith(async query => {
      await answer.promise;
      return dailyRecordsFixture(query);
    });
    const person = sortButton(host, "Person");
    await act(async () => person.focus());
    await act(async () => person.click());
    assert.deepEqual([last().sort, last().offset, last().selectionDigest], ["person-asc", undefined, undefined]);
    assert.ok(document.activeElement === person);
    assert.ok(host.querySelector('tbody button[aria-expanded="true"]'));
    assert.match(host.querySelector("thead .records-result")?.textContent ?? "", /Previous result/u);
    assert.equal(button(host, "Previous").getAttribute("aria-disabled"), "true");
    await act(async () => answer.resolve());
    assert.ok(document.activeElement === person);
    assert.equal(host.querySelectorAll("tbody button[aria-expanded]").length, 100);
    assert.doesNotMatch(host.textContent ?? "", /Previous result/u);
  }));

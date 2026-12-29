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
import { dailyRecordsFixture, RECORD_DIGEST, RECORDS_STALE } from "../../../../support/fixtures/dashboard/daily-records-fixture.js";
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
const activeSorts = (host: HTMLElement) => sorts(host).filter(entry => !entry.endsWith(" none"));
const arrows = (host: HTMLElement) => [...host.querySelectorAll("thead th[aria-sort] .ds-table-sort > svg:not(.invisible)")].map(arrow => arrow.closest("th")?.textContent);
const people = (host: HTMLElement) => [...host.querySelectorAll("tbody th")].map(cell => cell.textContent);
const busy = (host: HTMLElement) => host.querySelector('thead [role="status"]');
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

it.each(["Person", "Workflow", "Result", "Time"])("turns %s descending, ascending and back to the normal order, then starts again", label =>
  withRecords(peopleRecordsFixture, async ({ host, last }) => {
    const column = label.toLowerCase();
    assert.deepEqual(sorts(host), ["Person none", "Workflow none", "Result none", "Time none"]);
    assert.deepEqual(arrows(host), []);
    const falling = { sort: `${column}-desc`, active: [`${label} descending`] };
    const steps = [falling, { sort: `${column}-asc`, active: [`${label} ascending`] }, { sort: undefined, active: [] }, falling];
    for (const { sort, active } of steps) {
      await act(async () => sortButton(host, label).click());
      assert.equal(last().sort, sort === "time-desc" ? undefined : sort);
      assert.deepEqual(activeSorts(host), active);
      assert.deepEqual(arrows(host), active.map(() => label));
    }
  }));

it("starts every other column at descending and reads nothing again for newest first", () =>
  withRecords(peopleRecordsFixture, async ({ host, last, reads }) => {
    await act(async () => sortButton(host, "Time").click());
    assert.deepEqual([activeSorts(host), reads(), busy(host) === null], [["Time descending"], 1, true]);
    const steps = [
      ["Person", "person-desc"], ["Time", undefined], ["Time", "time-asc"], ["Result", "result-desc"], ["Result", "result-asc"],
      ["Workflow", "workflow-desc"], ["Person", "person-desc"],
    ] as const;
    for (const [label, sort] of steps) {
      await act(async () => sortButton(host, label).click());
      assert.equal(last().sort, sort);
      assert.deepEqual(activeSorts(host), [`${label} ${sort?.endsWith("-asc") ? "ascending" : "descending"}`]);
    }
  }));

it("keeps the shown rows and their sort through quick clicks and ignores answers that arrive late", () =>
  withRecords(peopleRecordsFixture, async ({ host, last, answerWith }) => {
    const normal = people(host);
    const answers: (() => void)[] = [];
    answerWith(query => {
      const { promise, resolve } = Promise.withResolvers<DailyRecordsWire>();
      answers.push(() => resolve(peopleRecordsFixture(query)));
      return promise;
    });
    const unchanged = () => {
      assert.deepEqual([people(host), activeSorts(host)], [normal, []]);
      assert.equal(busy(host)?.getAttribute("aria-label"), "Updating records");
      assert.ok(button(host, "Export").hasAttribute("disabled"));
    };
    for (const sort of ["person-desc", "person-asc", undefined]) {
      await act(async () => sortButton(host, "Person").click());
      assert.equal(last().sort, sort);
      unchanged();
    }
    await act(async () => answers[1]?.());
    unchanged();
    await act(async () => answers[0]?.());
    unchanged();
    await act(async () => answers[2]?.());
    assert.deepEqual([people(host), activeSorts(host), busy(host) === null], [normal, [], true]);

    await act(async () => sortButton(host, "Person").click());
    unchanged();
    await act(async () => answers[3]?.());
    assert.deepEqual([people(host)[0], activeSorts(host)], ["Unidentified", ["Person descending"]]);
    await act(async () => sortButton(host, "Time").click());
    assert.deepEqual([people(host)[0], activeSorts(host)], ["Unidentified", ["Person descending"]]);
    await act(async () => answers[4]?.());
    assert.deepEqual([people(host), activeSorts(host)], [normal, ["Time descending"]]);
  }));

it("hides the old rows and says Records changed when a sort finds them stale, then reads the same sort", () =>
  withRecords(peopleRecordsFixture, async ({ host, last, reads, answerWith }) => {
    answerWith(() => Promise.reject(RECORDS_STALE));
    await act(async () => sortButton(host, "Result").click());
    assert.match(host.querySelector('[role="alert"]')?.textContent ?? "", /Records changed/u);
    assert.deepEqual(people(host), []);
    assert.ok(button(host, "Export").hasAttribute("disabled"));
    answerWith(peopleRecordsFixture);
    await act(async () => button(host, "Refresh").click());
    assert.deepEqual([last().sort, reads()], ["result-desc", 3]);
    assert.deepEqual(activeSorts(host), ["Result descending"]);
    assert.ok(host.querySelector('[role="alert"]') === null);
  }));

it("drops a workflow sort when one workflow leaves no Workflow column", () =>
  withRecords(peopleRecordsFixture, async ({ host, last }) => {
    await act(async () => sortButton(host, "Workflow").click());
    assert.equal(last().sort, "workflow-desc");
    await chooseRecordFilter(host, "Workflow", "Separations");
    assert.deepEqual([last().workflow, last().sort], ["separations", undefined]);
    assert.deepEqual(sorts(host), ["Person none", "Result none", "Time none"]);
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
    assert.deepEqual([last().sort, last().offset, last().selectionDigest], ["person-desc", undefined, undefined]);
    assert.ok(document.activeElement === person);
    assert.ok(host.querySelector('tbody button[aria-expanded="true"]'));
    assert.equal(host.querySelector("thead .records-result")?.textContent, "Result");
    assert.equal(busy(host)?.getAttribute("aria-label"), "Updating records");
    assert.ok(busy(host)?.closest(".invisible"));
    await vi.waitFor(() => assert.ok(busy(host)?.closest(".invisible") === null));
    assert.equal(button(host, "Previous").getAttribute("aria-disabled"), "true");
    await act(async () => answer.resolve());
    assert.ok(document.activeElement === person);
    assert.equal(host.querySelectorAll("tbody button[aria-expanded]").length, 100);
    assert.ok(busy(host) === null);
    assert.doesNotMatch(host.textContent ?? "", /Previous result/u);
  }));

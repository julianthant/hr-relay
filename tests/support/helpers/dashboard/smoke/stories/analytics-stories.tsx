import type { Locator, Page } from "@playwright/test";
import { useState } from "react";
import { ActivityReport } from "../../../../../../src/dashboard/surfaces/activity/activity.js";
import type { ActivityBrowse, ActivityDrilldownData } from "../../../../../../src/dashboard/surfaces/activity/activity-drilldown-model.js";
import type { ActivityViewState } from "../../../../../../src/dashboard/surfaces/activity/activity-view-model.js";
import type { ViewRoute } from "../../../../../../src/dashboard/app/navigation/view-route-model.js";
import { ANALYTICS_STORY_RANGE, ANALYTICS_STORY_TODAY, LONG_LOG_PATH, analyticsStoryReport, type AnalyticsStoryOptions } from "../../../../fixtures/dashboard/analytics-story-fixtures.js";
import type { ActivitySampleState } from "../../../../fixtures/dashboard/activity-sample.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { StoryFrame } from "./story-frame.js";
import { ViewNavigationHost } from "./view-navigation-host.js";

interface Scene {
  readonly report?: AnalyticsStoryOptions;
  readonly range?: string;
  readonly browse?: ActivityBrowse;
  readonly pane?: true;
  readonly play?: (page: Page) => Promise<void>;
  readonly story?: Partial<Story>;
}

function AnalyticsStoryPage({ scene }: { scene: Scene }) {
  const [range, setRange] = useState(scene.range ?? ANALYTICS_STORY_RANGE);
  const [useReport] = useState(() => analyticsStoryReport(scene.report));
  const initial: ViewRoute = scene.browse === undefined ? {} : { activityBrowse: scene.browse };
  const report = <ActivityReport range={range} onRange={setRange} today={ANALYTICS_STORY_TODAY} useReport={useReport} />;
  return <StoryFrame><ViewNavigationHost initial={initial}>{scene.pane ? <main className="flex min-h-0 flex-1">
    <div className="settings-content flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto max-[1199px]:mt-[56px]">
      <div className="settings-tab-body flex flex-col">{report}</div>
    </div>
  </main> : <main className="min-h-0 flex-1 overflow-y-auto px-8 py-6">{report}</main>}</ViewNavigationHost></StoryFrame>;
}

const READY = '[aria-label="Analytics report"] >> text="Runs"';
function scene(title: string, input: Scene = {}): Story {
  return { title, render: () => <AnalyticsStoryPage scene={input} />, ready: READY, ...(input.play === undefined ? {} : { play: input.play }), ...input.story };
}

const history = (page: Page) => page.getByRole("region", { name: "Runs history", exact: true });
const openMenu = (name: string | RegExp) => async (page: Page): Promise<void> => {
  await history(page).getByRole("button", { name, exact: typeof name === "string" }).press("Enter");
};
const period = (name: string) => async (page: Page): Promise<void> => {
  await history(page).getByRole("button", { name: / Dates$/u }).click();
  await page.getByRole("menuitemradio", { name, exact: true }).click();
};
const click = (name: string | RegExp, role: "button" | "link" | "radio" | "menuitemradio" = "button") => async (page: Page): Promise<void> => {
  await page.getByRole(role, { name, exact: typeof name === "string" }).first().click();
};
const then = (...steps: readonly ((page: Page) => Promise<void>)[]) => async (page: Page): Promise<void> => { for (const step of steps) await step(page); };
const RUNS = '[aria-label="Analytics runs"]';
const browse = (selection: Partial<ActivityBrowse>): ActivityBrowse => ({ metric: "completed", page: 0, ...selection });
const drill = (title: string, selection: Partial<ActivityBrowse>, ready: string, extra: Partial<Scene> = {}): Story =>
  scene(title, { browse: browse(selection), story: { ready: `${RUNS} >> ${ready}` }, ...extra });

const VIEW = {
  loaded: scene("The report for the week"),
  loading: scene("The report being read", { report: { scenario: "loading" }, story: { ready: 'text="Analytics"', slowFetch: { region: '[aria-label="Loading analytics report"]' } } }),
  unavailable: scene("The report could not be read", { report: { scenario: "unavailable" }, story: { ready: 'text="Could not load Analytics"' } }),
} satisfies Record<ActivityViewState["state"], Story>;

type ReportContents = Exclude<ActivitySampleState, "normal" | "loading" | "unavailable">;
const selectLongWorkflow = then(openMenu("All workflows"), click(/^Separations for/u, "menuitemradio"));
const CONTENTS = {
  "one-run": scene("One run without assistant activity", { report: { scenario: "one-run" } }),
  "long-name": scene("A long workflow selected", { report: { scenario: "long-name" },
    play: selectLongWorkflow, story: { ready: 'button:has-text("Separations for")' } }),
  empty: scene("A period with no runs", { report: { scenario: "empty" }, story: { ready: 'text="No runs in this period"' } }),
  incomplete: scene("A report with no times or evidence", { report: { scenario: "incomplete" }, story: { ready: 'text="Runs"' } }),
} satisfies Record<ReportContents, Story>;

type View = "independent" | "workflow-tooltip"
  | "chart-hover" | "chart-focus" | "dates" | "custom" | "workflows" | "focus" | "range-30d" | "range-90d" | "range-refused" | "period-updating" | "one-workflow" | "workflow-details";
async function inspectChart(page: Page, input: "pointer" | "keyboard") {
  const legend = history(page).locator(".analytics-legend");
  const failed = legend.getByRole("button", { name: "Open failed runs" });
  await failed.waitFor();
  await page.evaluate(() => document.fonts.ready);
  const positions = () => legend.evaluate(node => {
    const top = node.getBoundingClientRect().top;
    const table = document.querySelector('table[aria-label="Workflows"]');
    if (!table) throw new Error("Missing Workflows table");
    return [...node.querySelectorAll("dd"), table].map(item => item.getBoundingClientRect().top - top);
  });
  const before = await positions();
  const cells = page.getByRole("grid", { name: "Runs per day" }).getByRole("gridcell");
  if (input === "pointer") await cells.nth(4).hover();
  else await cells.first().press("End");
  await failed.and(legend.locator("button:disabled")).waitFor();
  const after = await positions();
  if (before.some((top, index) => top !== after[index])) throw new Error(`Chart inspection moved metrics or Workflows from ${before.join(", ")} to ${after.join(", ")}`);
}

const PICK = {
  independent: scene("A month of runs, a week of workflows and 90 days of Assistant usage", {
    play: async page => {
      await history(page).getByRole("radio", { name: "30d" }).press("Space");
      await page.getByRole("region", { name: "Assistant", exact: true }).getByRole("button", { name: / Dates$/u }).click();
      await page.getByRole("menuitemradio", { name: "Last 90 days" }).click();
    },
    story: { ready: '[aria-label="Assistant"] header button[aria-label="Jun 29 – Sep 26, 2026 · Last 90 days Dates"]' },
  }),
  "workflow-tooltip": scene("Full workflow name on hover", { report: { scenario: "long-name" },
    play: then(selectLongWorkflow, async page => page.getByRole("button", { name: /^Separations for/u }).locator(".truncate").hover()), story: { ready: "role=tooltip" } }),
  "chart-hover": scene("Runs figures for the day under the pointer", {
    play: page => inspectChart(page, "pointer"),
    story: { ready: '[data-analytics-period]:text-is("Sep 24, 2026")' },
  }),
  "chart-focus": scene("Runs figures for the last day by keyboard", {
    play: page => inspectChart(page, "keyboard"),
    story: { ready: '[data-analytics-period]:text-is("Sep 26, 2026")' },
  }),
  dates: scene("Date presets", { play: openMenu(/ Dates$/u), story: { ready: "role=menu" } }),
  custom: scene("Custom date fields", { play: period("Custom date"), story: { ready: 'button[aria-label^="Choose end date"]' } }),
  workflows: scene("Workflow menu", { play: openMenu("All workflows"), story: { ready: "role=menu" } }),
  focus: scene("Focused workflow", { play: async page => page.getByRole("button", { name: "Show Separations details" }).focus(), story: { ready: "tbody button:focus" } }),
  "range-30d": scene("The last 30 days", { play: async page => history(page).getByRole("radio", { name: "30d" }).press("Space"), story: { ready: 'text="Runs"' } }),
  "range-90d": scene("The last 90 days", { play: period("Last 90 days"), story: { ready: 'text="Runs"' } }),
  "range-refused": scene("An address with a date range that is not valid", { range: "later..earlier", story: { ready: '[aria-label="Runs history"] >> text="Choose both dates"'  } }),
  "period-updating": scene("The next period read while the last one stays", { range: "2026-08-28..2026-09-26", report: { held: true }, story: { ready: '[aria-label="Runs history"] [data-analytics-reading] > *'  } }),
  "one-workflow": scene("One workflow chosen", { play: then(openMenu("All workflows"), click("Separations", "menuitemradio")), story: { ready: 'button:has-text("Separations")' } }),
  "workflow-details": scene("A workflow row opened", { play: click("Show Separations details"), story: { ready: 'text="Open runs"' } }),
} satisfies Record<View, Story>;

const METRIC = {
  completed: drill("Done runs of a workflow", { workflow: "sample-separations" }, '[aria-label="Search runs"]'),
  outstanding: drill("Outstanding runs", { metric: "outstanding" }, '[aria-label="Search runs"]'),
  failed: drill("Failed runs", { metric: "failed" }, '[aria-label="Search runs"]'),
  timed: drill("Runs with a recorded time", { metric: "timed" }, '[aria-label="Search runs"]'),
} satisfies Record<ActivityBrowse["metric"], Story>;

const LIST = {
  loaded: drill("A page of runs", { workflow: "sample-person-lookup" }, '[aria-label="Search runs"]'),
  unavailable: drill("A workflow with no runs in the period", { workflow: "nowhere" }, 'text="This workflow has no runs in the selected period"'),
} satisfies Record<ActivityDrilldownData["state"], Story>;

type Box = NonNullable<Awaited<ReturnType<Locator["boundingBox"]>>>;

function checkTooltipBounds(box: Box | null, nav: Box | null, viewport: ReturnType<Page["viewportSize"]>, before: Box) {
  if (!box || !nav || !viewport || box.x < 0 || box.x + box.width > viewport.width || box.y < 0 ||
    box.y + box.height > before.y || (box.y < nav.y + nav.height + 2 && box.y + box.height > nav.y - 2)) {
    throw new Error("The full label must fit clear of the path focus ring and Logs heading");
  }
}

function checkLogsHeading(before: Box, after: Box | null) {
  if (!after || after.x !== before.x || after.y !== before.y || after.width !== before.width || after.height !== before.height) throw new Error("The Logs heading moved");
}

async function inspectLogPath(page: Page, subject: string, shortest: number) {
  const path = page.getByRole("navigation", { name: "Analytics breadcrumbs" });
  const first = path.getByRole("button", { name: "Analytics", exact: true });
  const title = `${LONG_LOG_PATH.workflowLabel} · done runs`;
  const parent = path.getByRole("button", { name: title, exact: true });
  const current = path.locator('[aria-current="page"]');
  const logs = page.getByRole("region", { name: "Selected run logs" });
  const heading = logs.getByRole("heading", { level: 2, name: subject, exact: true });
  await heading.waitFor();
  await page.evaluate(() => document.fonts.ready);
  const before = await heading.boundingBox();
  const staticLabel = await current.evaluate((node, text) => node.textContent === text && node.tabIndex === -1 &&
    !node.hasAttribute("role") && !node.hasAttribute("aria-label"), subject);
  if (!before || !staticLabel) throw new Error("Expected visible Logs and the full current label as plain text");
  for (const item of [parent, current]) {
    const clipped = await item.evaluate(node => node.clientWidth > 0 && node.scrollWidth > node.clientWidth && getComputedStyle(node).textOverflow === "ellipsis");
    if (!clipped) throw new Error("Expected both long path labels to truncate");
  }
  const reveal = async (name: string) => {
    const tip = page.getByRole("tooltip", { name, exact: true });
    await tip.waitFor();
    const fits = await tip.evaluate((node, text) => node.textContent === text &&
      node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight, name);
    if (!fits) throw new Error("The visible tooltip must show the whole name");
    const box = await tip.boundingBox();
    if (name === subject && box && box.height <= shortest) throw new Error(`Expected a run name taller than ${String(shortest)}px`);
    const nav = await path.boundingBox();
    const after = await heading.boundingBox();
    const viewport = page.viewportSize();
    checkTooltipBounds(box, nav, viewport, before);
    checkLogsHeading(before, after);
  };
  await logs.focus();
  await page.keyboard.press("Shift+Tab");
  if (!await parent.evaluate(node => node.matches(":focus-visible") && getComputedStyle(node).outlineWidth === "2px")) throw new Error("Missing middle parent focus ring");
  await reveal(title);
  await page.keyboard.press("Shift+Tab");
  if (!await first.evaluate(node => node.matches(":focus-visible"))) throw new Error("Cannot reach Analytics");
  await page.getByRole("tooltip").waitFor({ state: "hidden" });
  await parent.hover();
  await reveal(title);
  await current.hover();
  await reveal(subject);
  await page.mouse.move(0, 0);
  await page.getByRole("tooltip").waitFor({ state: "hidden" });
  await logs.focus();
}

async function openNextLog(page: Page, row: number) {
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Enter");
  const list = page.getByRole("region", { name: "Analytics runs" });
  await list.getByRole("heading", { level: 2, name: "Person lookup · done runs" }).and(page.locator(":focus")).waitFor();
  await list.getByRole("link", { name: new RegExp(`, row ${String(row)}$`, "u") }).press("Enter");
}

async function inspectLogPaths(page: Page) {
  await inspectLogPath(page, LONG_LOG_PATH.subject, 28);
  await openNextLog(page, 2);
  await inspectLogPath(page, LONG_LOG_PATH.wrappedSubject, page.viewportSize()?.width === 1024 ? 36 : 28);
  await openNextLog(page, 3);
}

type Browse = "search" | "search-none" | "ordered" | "second-page" | "run-open" | "run-missing" | "page-missing" | "reading" | "outstanding-status";
const BROWSE = {
  search: drill("A search that matches some runs", { query: "morgan" }, 'text=/ of \\d+ runs/'),
  "search-none": drill("A search that matches nothing", { query: "zzz" }, 'text="No runs match your search"'),
  ordered: drill("Runs ordered by duration, longest first", { sort: { column: "duration", direction: "descending" } }, '[aria-label="Run order"]'),
  "second-page": drill("The second page of runs", { page: 1 }, 'text=/21–\\d+ of/'),
  "run-open": drill("One run's logs", { workflow: "sample-person-lookup", run: "activity-sample-29" }, 'text="Run input"', {
    pane: true, report: { scenario: "long-name" }, play: inspectLogPaths,
  }),
  "run-missing": drill("A run that is not in the result", { run: "nowhere" }, 'text="This run is not part of the selected Analytics result"'),
  "page-missing": scene("A page past the last one", { browse: browse({ page: 9 }), story: { ready: 'text="This list is gone"' } }),
  reading: scene("A list being read", { browse: browse({}), report: { browsePending: true }, story: { ready: '[aria-label="Loading Analytics runs"]', slowFetch: { region: '[aria-label="Loading Analytics runs"]' } } }),
  "outstanding-status": drill("Outstanding runs show their status", { metric: "outstanding" }, 'text="Status"'),
} satisfies Record<Browse, Story>;

type Export = "exporting" | "failed";
const EXPORT = {
  exporting: scene("An export waiting on its file", { report: { export: "never" }, play: click("Export"), story: { ready: 'button[aria-busy="true"]' } }),
  failed: scene("An export that did not complete", { report: { export: "fail" }, play: click("Export"), story: { ready: `text="Could not export report"` } }),
} satisfies Record<Export, Story>;

export const ANALYTICS_STORIES = defineSurface("analytics", { view: VIEW, contents: CONTENTS, pick: PICK, metric: METRIC, list: LIST, browse: BROWSE, export: EXPORT });

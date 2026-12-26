import { createDashboardClient, type DashboardClient } from "../../../../src/dashboard/client/index.js";
import type { WorkflowCatalogEntry } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import type { NavbarData } from "../../../../src/dashboard/surfaces/shell/search/navbar-view-model.js";
import type { PaletteSheet, PaletteWorkflow } from "../../../../src/dashboard/surfaces/shell/search/search-palette-model.js";
import { buildWorkspaceSearchData } from "./search-sample.js";
import { QUEUE_STORY_DAY, queueStoryRow } from "./queue-row-story-surfaces.js";

const entry = (id: string, label: string, categoryId: string, icon: WorkflowCatalogEntry["icon"]): WorkflowCatalogEntry =>
  ({ id, label, categoryId, role: { kind: "standalone" }, icon, source: "served", launch: { state: "served" } });

export const SHELL_STORY_WORKFLOWS: readonly WorkflowCatalogEntry[] = Object.freeze([
  entry("person-lookup", "Person Lookup", "Lookup", "Search"),
  entry("separations", "Separations", "Separations", "UserMinus"),
  entry("onboarding", "Onboarding", "Onboarding", "UserPlus"),
  entry("work-study", "Work-Study", "Work-Study", "ClipboardCheck"),
]);

export const SHELL_STORY_COUNTS_IDLE: ReadonlyMap<string, number> = new Map();
export const SHELL_STORY_COUNTS_RUNNING: ReadonlyMap<string, number> = new Map([["person-lookup", 3], ["onboarding", 12], ["work-study", 1]]);

export const SEARCH_STORY_WORKFLOWS: readonly PaletteWorkflow[] = Object.freeze(SHELL_STORY_WORKFLOWS.map(({ id, label, icon }) => ({ id, label, icon })));
const SHEETS: readonly PaletteSheet[] = Object.freeze([{ id: "sheet-1", name: "Spring roster", detail: "Updated today" }, { id: "sheet-2", name: "Separations tracker", detail: "Updated yesterday" }]);

const ROWS = [queueStoryRow("running", 2), queueStoryRow("failed", 7), queueStoryRow("done", 6)];
const SEARCH_TODAY = QUEUE_STORY_DAY;
const served = buildWorkspaceSearchData({ today: SEARCH_TODAY, day: QUEUE_STORY_DAY, rows: ROWS, workflowLabel: () => "Person Lookup" });

export const SEARCH_STORY_DATA = Object.freeze({
  single: Object.freeze<NavbarData>({ ...served, results: [{ ...served.results[0], subject: "Morgan Rivera Anderson Campbell Montgomery Ellis Cooper Walker Taylor" }] }),
  disabled: Object.freeze<NavbarData>({ ...served, results: [{ ...served.results[0], unopenable: true }] }),
  missing: Object.freeze<NavbarData>({ today: SEARCH_TODAY, counts: {}, results: [], unavailable: "Runs", sheetsUnavailable: "Spreadsheets" }),
  results: Object.freeze<NavbarData>({ ...served, sheets: SHEETS }),
  "more-failed": Object.freeze<NavbarData>({ ...served, totalMatches: 23, retryMore: () => undefined }),
  "more-runs": Object.freeze<NavbarData>({ ...served, totalMatches: 23, sheets: SHEETS }),
  loading: Object.freeze<NavbarData>({ today: SEARCH_TODAY, counts: {}, results: [], loading: true }),
  unavailable: Object.freeze<NavbarData>({ today: SEARCH_TODAY, counts: {}, results: [], unavailable: "Search is unavailable. Try again shortly." }),
  "sheets-unavailable": Object.freeze<NavbarData>({ ...served, sheetsUnavailable: "Spreadsheets are unavailable." }),
});

export function inertDashboardClient(): DashboardClient {
  return createDashboardClient({ baseUrl: "http://relay.story.test", fetchImpl: () => new Promise<Response>(() => undefined) });
}

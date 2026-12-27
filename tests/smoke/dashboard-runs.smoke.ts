import type { Page } from "@playwright/test";
import { CrossDateSearchPageSchema } from "../../src/models/dashboard/search.js";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

test.use({ scenario: "live-lifecycle" });

const OPENABLE_RUNS = ["queuedRun", "runningRun", "doneRun", "cancelledRun"] as const;
const REFUSED_RUNS = ["failedRun", "openGateRun", "parkedRun"] as const;

for (const viewport of DESKTOP_VIEWPORTS) {
  test.describe(`run panel at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    for (const key of OPENABLE_RUNS) {
      test(`${key} opens its logs`, async ({ dashboard, page }) => {
        await dashboard.open();
        await expect(page.getByText("Select a run", { exact: true })).toBeVisible();
        await dashboard.openRun(dashboard.runId(key));
        await expect(dashboard.runPanel.getByRole("heading", { level: 2 })).toBeVisible();
        await expect(dashboard.runPanel.getByRole("region", { name: "Run logs" })).toBeVisible();
        await dashboard.expectNoSidewaysScroll();
      });
    }
  });
}

for (const key of REFUSED_RUNS) {
  test(`${key} opens its panel and shows the known logs refusal`, async ({ dashboard, failures }) => {
    const runId = dashboard.runId(key);
    if (key === "openGateRun") {
      const conflict = new RegExp(String.raw`^(?:http 409: GET |console: Failed to load resource: the server responded with a status of 409 \(Conflict\) )http://127\.0\.0\.1:\d+/api/v1/runs/${runId}$`, "u");
      failures.allow(conflict, "The seeded open-gate run refuses its detail read with a conflict.");
    }
    await dashboard.open();
    await dashboard.openRun(runId);
    const refusal = dashboard.runPanel.getByText("These logs don't match this run.", { exact: true });
    await expect(refusal, "known refusal; move this run to OPENABLE_RUNS once its logs load").toBeVisible();
    await expect(dashboard.runPanel.getByRole("region", { name: "Run logs" })).toBeHidden();
  });
}

test("an open run survives Reload and closes on Back", async ({ dashboard, page }) => {
  await dashboard.open();
  const runId = dashboard.runId("doneRun");
  await dashboard.openRun(runId);
  await expect(dashboard.runPanel.getByRole("region", { name: "Run logs" })).toBeVisible();
  await page.reload();
  await dashboard.expectRunOpen(runId);
  await expect(dashboard.runPanel.getByRole("region", { name: "Run logs" })).toBeVisible();
  await page.goBack();
  await expect(page.getByText("Select a run", { exact: true })).toBeVisible();
  await expect(page.locator(".dashboard-log-column").getByRole("alert")).toHaveCount(0);
});

test("switching runs replaces the panel with the newly chosen run", async ({ dashboard }) => {
  await dashboard.open();
  await dashboard.openRun(dashboard.runId("doneRun"));
  await expect(dashboard.runPanel.getByText("Done", { exact: true }).first()).toBeVisible();
  await expect(dashboard.runPanel.getByRole("region", { name: "Run logs" })).toBeVisible();
  await dashboard.openRun(dashboard.runId("cancelledRun"));
  await expect(dashboard.runPanel.getByText("Cancelled", { exact: true }).first()).toBeVisible();
  await expect(dashboard.runPanel.getByText("Done", { exact: true })).toHaveCount(0);
});

function wrongDayLink(page: Page, baseUrl: string, run: string) {
  expect(page.url()).toBe("about:blank");
  const link = new URL("/", baseUrl);
  link.searchParams.set("day", "2025-01-02");
  link.searchParams.set("run", run);
  const documents: string[] = [];
  page.on("request", request => {
    if (request.resourceType() === "document") documents.push(request.url());
  });
  return { link, documents };
}

test("a link with the wrong day opens the exact run on its own day", async ({ dashboard, page, seeded }) => {
  const run = dashboard.runId("doneRun");
  const { link, documents } = wrongDayLink(page, seeded.baseUrl, run);
  const searches: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.searchParams.get("q") === run) searches.push(url.pathname);
  });
  await page.goto(link.href);
  await expect(dashboard.sidebar).toBeVisible();
  await dashboard.expectRunOpen(run);
  await expect(dashboard.runPanel.getByRole("region", { name: "Run logs" })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("day")).toBe(seeded.day);
  expect(searches).toHaveLength(1);
  expect(documents).toEqual([link.href]);
});

for (const outcome of ["deleted", "missing", "failed"] as const) {
  test(`a wrong-day link stops after one search when the run is ${outcome}`, async ({ dashboard, page, failures, seeded }) => {
    if (outcome === "failed") {
      failures.allow(/^(?:http 503: GET |console: Failed to load resource: the server responded with a status of 503 .* )http:\/\/127\.0\.0\.1:\d+\/api\/v1\/search\?/u, "The exact lookup failed");
    }
    const run = dashboard.runId("doneRun");
    const { link, documents } = wrongDayLink(page, seeded.baseUrl, run);
    let searches = 0;
    await page.route(url => url.pathname === "/api/v1/search" && url.searchParams.get("q") === run, async route => {
      searches++;
      if (outcome === "failed") return route.fulfill({ status: 503 });
      const result = CrossDateSearchPageSchema.parse(await (await route.fetch()).json());
      const results = result.results.map(row => outcome === "deleted" ? { ...row, partitionDay: "2025-01-03" } : { ...row, runId: dashboard.runId("cancelledRun") });
      await route.fulfill({ json: { ...result, results } });
    });
    await page.goto(link.href);
    await expect(dashboard.sidebar).toBeVisible();
    const message = outcome === "failed" ? "Could not load logs" : "Run unavailable";
    await expect(page.getByText(message, { exact: true })).toBeVisible();
    await expect(page.locator(".dashboard-log-column").getByRole("alert")).toHaveText(message);
    expect(new URL(page.url()).searchParams.get("day")).toBe(outcome === "deleted" ? "2025-01-03" : "2025-01-02");
    expect(searches).toBe(1);
    expect(documents).toEqual([link.href]);
  });
}

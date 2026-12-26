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

test("a link with the wrong day opens the exact run on its own day", async ({ dashboard, page }) => {
  await dashboard.open();
  const run = dashboard.runId("doneRun");
  const link = new URL(page.url());
  const day = link.searchParams.get("day");
  link.searchParams.set("day", "2025-01-02");
  link.searchParams.set("run", run);
  const searches: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.searchParams.get("q") === run) searches.push(url.pathname);
  });
  await page.goto(link.href);
  await dashboard.expectRunOpen(run);
  await expect(dashboard.runPanel.getByRole("region", { name: "Run logs" })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("day")).toBe(day);
  expect(searches).toHaveLength(1);
});

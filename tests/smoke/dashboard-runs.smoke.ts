import type { Route } from "@playwright/test";
import { DashboardStreamEnvelopeSchema } from "../../src/models/dashboard/subscription.js";
import { DESKTOP_VIEWPORTS } from "../support/helpers/dashboard/smoke/dashboard-page.js";
import { expect, showLogs, test } from "../support/helpers/dashboard/smoke/smoke-fixtures.js";

test.use({ scenario: "live-lifecycle" });

const OPENABLE_RUNS = ["queuedRun", "runningRun", "doneRun", "failedRun", "cancelledRun"] as const;
const REFUSED_RUNS = ["failedRun", "openGateRun", "parkedRun"] as const;

function withoutFailureEvent(event: string, runId: string, failureId: string): string | undefined {
  const start = event.indexOf("data: ") + "data: ".length;
  const envelope = DashboardStreamEnvelopeSchema.parse(JSON.parse(event.slice(start)));
  const panel = "rows" in envelope ? envelope.rows.find(row => row.model === "run-panel")?.value : undefined;
  if (panel === undefined) return undefined;
  if (panel.state !== "available") throw new Error("The seeded failed run has no available panel");
  const failure = panel.sections.find(section => section.section === "failure")?.payload;
  if (failure?.state !== "available") throw new Error("The seeded failed run has no available failure");
  const { attempt, traceId } = panel.detail.header;
  const native = { runId, attempt, traceId, spanPath: traceId, nodeId: "crm-dates" };
  expect(failure.value).toMatchObject({ runId, failureId, attempt, traceId, nodeId: "crm-dates", native });
  delete failure.value.native;
  return event.slice(0, start) + JSON.stringify(envelope);
}

async function serveWithoutFailureEvent(route: Route, runId: string, failureId: string): Promise<void> {
  const { body } = await fetch(route.request().url(), { headers: route.request().headers() });
  if (body === null) throw new Error("The failed run's stream has no body");
  let served = "";
  let unread = "";
  for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
    const events = (unread + chunk).split("\n\n");
    unread = events.pop() ?? "";
    for (const event of events) {
      const stripped = withoutFailureEvent(event, runId, failureId);
      served += `${stripped ?? event}\n\n`;
      if (stripped === undefined) continue;
      await route.fulfill({ contentType: "text/event-stream", body: served });
      return;
    }
  }
  throw new Error("The failed run's stream ended before its panel");
}

for (const viewport of DESKTOP_VIEWPORTS) {
  test.describe(`run panel at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    for (const key of OPENABLE_RUNS) {
      test(`${key} opens its logs`, async ({ dashboard, page }) => {
        await dashboard.open();
        await expect(page.getByText("Select a run", { exact: true })).toBeVisible();
        await dashboard.openRun(dashboard.runId(key));
        await expect(dashboard.runPanel.getByRole("heading", { level: 2 })).toBeVisible();
        await showLogs(dashboard.runPanel);
        await dashboard.expectNoSidewaysScroll();
      });
    }
  });
}

for (const key of REFUSED_RUNS) {
  test(`${key} opens its panel and shows the known logs refusal`, async ({ dashboard, failures, page }) => {
    const runId = dashboard.runId(key);
    if (key === "openGateRun") {
      const conflict = new RegExp(String.raw`^(?:http 409: GET |console: Failed to load resource: the server responded with a status of 409 \(Conflict\) )http://127\.0\.0\.1:\d+/api/v1/runs/${runId}$`, "u");
      failures.allow(conflict, "The seeded open-gate run refuses its detail read with a conflict.");
    }
    if (key === "failedRun") {
      const runStream = new RegExp(String.raw`/events/v1\?topics=dashboard-day:[^,]+,run:${runId}(?:&|$)`, "u");
      await page.route(runStream, route => serveWithoutFailureEvent(route, runId, dashboard.runId("failureId")));
    }
    await dashboard.open();
    await dashboard.openRun(runId);
    const refusal = dashboard.runPanel.getByText("These logs don't match this run.", { exact: true });
    await expect(refusal, "known refusal; move this run to OPENABLE_RUNS once its logs load").toBeVisible();
    await expect(dashboard.runPanel.getByRole("region", { name: "Run logs" })).toBeHidden();
    await expect(dashboard.runPanel.getByRole("region", { name: /^Run (?:data|logs)$/u, includeHidden: true })).toHaveCount(0);
    await expect(dashboard.runPanel.getByRole("button", { name: /^(?:Search logs|View (?:data|logs))$/u })).toHaveCount(0);
    if (key === "failedRun") await page.unrouteAll({ behavior: "wait" });
  });
}

test("an open run survives Reload and closes on Back", async ({ dashboard, page }) => {
  await dashboard.open();
  const runId = dashboard.runId("doneRun");
  await dashboard.openRun(runId);
  await showLogs(dashboard.runPanel);
  await page.reload();
  await dashboard.expectRunOpen(runId);
  await showLogs(dashboard.runPanel);
  await page.goBack();
  await expect(page.getByText("Select a run", { exact: true })).toBeVisible();
});

test("switching runs replaces the panel with the newly chosen run", async ({ dashboard }) => {
  await dashboard.open();
  await dashboard.openRun(dashboard.runId("doneRun"));
  await expect(dashboard.runPanel.getByText("Done", { exact: true }).first()).toBeVisible();
  await showLogs(dashboard.runPanel);
  await dashboard.openRun(dashboard.runId("cancelledRun"));
  await expect(dashboard.runPanel.getByText("Cancelled", { exact: true }).first()).toBeVisible();
  await expect(dashboard.runPanel.getByText("Done", { exact: true })).toHaveCount(0);
});

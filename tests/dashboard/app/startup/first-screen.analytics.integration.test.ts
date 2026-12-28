// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it, vi } from "vitest";
import { DAY } from "../../../support/helpers/backend/dashboard-harness.js";
import { disposeHttpRouteHarness, harness } from "../../../support/helpers/backend/http-route-harness.js";
import { MOCK_WORKFLOW_COMPOSITION } from "../../../support/helpers/dashboard/mock-world/workflow-composition.js";
import { active, dashboardServer, start } from "./startup-harness.js";

afterEach(disposeHttpRouteHarness);

const served: typeof MOCK_WORKFLOW_COMPOSITION = workflows => ({ ...MOCK_WORKFLOW_COMPOSITION(workflows), useActivityReport: undefined });
const profile = { "/api/v1/profile/state": () => Response.json(active) };
const population = "/api/v1/reports/activity/population";
const wait = { timeout: 5_000, interval: 50 };

async function retryAnalytics(host: HTMLElement) {
  const results = host.querySelector('[aria-label="Analytics results"]');
  assert.ok(results);
  assert.match(results.textContent ?? "", /Could not load Analytics/u);
  const retry = [...results.querySelectorAll("button")].find(button => button.textContent === "Retry");
  assert.ok(retry && !retry.disabled);
  await act(async () => retry.click());
}

it.each(["stalled", "refused"])("keeps a %s population through the first deferred month counts and refreshes on a later change", async outcome => {
  const backend = await harness();
  const stream = Promise.withResolvers<(count?: number) => void>();
  const server = dashboardServer(undefined, stream.resolve);
  const held = Promise.withResolvers<Response>();
  const reads: AbortSignal[] = [];
  const app = await start(profile, (url, init) => {
    if (new URL(url).pathname !== population) return server(url, init);
    assert.ok(init?.signal);
    reads.push(init.signal);
    if (reads.length > 1) return backend.app.request(url, init);
    return outcome === "stalled" ? held.promise : new Response("refused", { status: 503 });
  }, `/?activity=${DAY}..${DAY}`, served);
  try {
    await vi.waitFor(() => assert.equal(reads.length, 1), wait);
    const publish = await stream.promise;
    if (outcome === "refused") await vi.waitFor(() => assert.match(app.firstDashboard(), /Could not load Analytics/u), wait);
    for (const count of [undefined, 3, 3]) {
      await act(async () => publish(count));
      assert.equal(reads.length, 1);
    }
    if (outcome === "stalled") {
      assert.equal(reads[0].aborted, false);
      assert.deepEqual(app.frames, ["loading"]);
      await act(async () => publish(4));
      await vi.waitFor(() => assert.equal(reads.length, 2), wait);
      assert.equal(reads[0].aborted, true);
      await act(async () => held.resolve(new Response("stale", { status: 503 })));
    } else {
      assert.deepEqual(app.frames, ["loading", "dashboard"]);
      await retryAnalytics(app.host);
    }
    await vi.waitFor(() => assert.match(app.host.textContent ?? "", /No runs in this period/u), wait);
    if (outcome === "stalled") assert.deepEqual(app.frames, ["loading", "dashboard"]);
    assert.equal(reads.length, 2);
    await act(async () => publish(5));
    await vi.waitFor(() => assert.equal(reads.length, 3), wait);
  } finally {
    held.resolve(new Response("closed", { status: 503 }));
    await app.stop();
  }
}, 30_000);

// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { dropKeptResults } from "../../../../src/dashboard/state/async-resource.js";
import { WorkflowExplorer } from "../../../../src/dashboard/surfaces/explorer/explorer.js";
import { launchWorkflows } from "../../../../src/dashboard/surfaces/run-start/run-launch-model.js";
import { parseWorkflows } from "../../../../src/dashboard/surfaces/shell/shell-model.js";
import { buildWorkflowCatalog } from "../../../../src/dashboard/surfaces/workflows/workflow-catalog-model.js";
import { createDashboardAppMount } from "../../../support/helpers/dashboard/dashboard-app-mount.js";
import { createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(world.cleanup, 60_000);

it("retains the selected Explorer definition across hidden resets and reads it once on reveal", async () => {
  const relay = await world.open();
  const { client } = relay;
  await client.readProfileSession();
  const bootstrap = await client.bootstrap();
  const catalog = buildWorkflowCatalog(launchWorkflows(parseWorkflows(bootstrap.workflows)));
  const requests: string[] = [];
  const send = globalThis.fetch;
  vi.stubGlobal("fetch", (url: RequestInfo | URL, init?: RequestInit) => {
    requests.push([init?.method ?? "GET", new URL(String(url)).pathname].join(" "));
    return send(url, init);
  });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const region = () => document.querySelector('[aria-label="Workflow definition"]');
  const ready = () => region()?.getAttribute("aria-busy") !== "true" && region()?.querySelector("#run-options") || undefined;
  try {
    await screen.mountSurface(client, createElement(TooltipProvider, null,
      createElement(WorkflowExplorer, { catalog, client, startingWorkflow: "person-lookup" })));
    const options = await relay.waitFor(ready, "Person Lookup options");
    assert.deepEqual(requests, ["GET /api/v1/explorer"]);
    visibility.mockReturnValue("hidden");
    await act(async () => dropKeptResults(client));
    await act(async () => dropKeptResults(client));
    assert.equal(region()?.getAttribute("aria-busy"), "true");
    assert.equal(region()?.querySelector("#run-options") === options, true);
    assert.deepEqual(requests, ["GET /api/v1/explorer"]);
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await relay.waitFor(ready, "the refreshed definition");
    assert.equal(region()?.querySelector("#run-options") === options, true);
    assert.deepEqual(requests, ["GET /api/v1/explorer", "GET /api/v1/explorer"]);
    assert.deepEqual(relay.stored.runs(), []);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    visibility.mockRestore();
    await screen.dispose();
  }
}, 180_000);

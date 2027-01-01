// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { afterEach, it, vi } from "vitest";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { DashboardCommandBindingProvider } from "../../../../src/dashboard/state/client-context.js";
import { commandBindingFixture } from "../../../support/helpers/dashboard/run-wiring-logs-harness.js";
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
  const { binding } = commandBindingFixture();
  function bind(descriptorHash: typeof bootstrap.descriptorHash) {
    const epoch = { client, bootstrap: { ...bootstrap, descriptorHash } };
    const request = { ...binding.authority.dayState.request, client, epoch };
    return { ...binding, authority: { ...binding.authority, epoch, catalog, dayState: { ...binding.authority.dayState, request } },
      scope: { ...binding.scope, client, authority: epoch, dayRequest: request } };
  }
  const original = bind(bootstrap.descriptorHash);
  const changed = bind(FingerprintSchema.parse(bootstrap.descriptorHash.startsWith("a") ? "b".repeat(64) : "a".repeat(64)));
  let select: (next: typeof original | undefined) => void;
  function Mounted() {
    const [current, setCurrent] = useState<typeof original | undefined>(original);
    select = setCurrent;
    return current && createElement(DashboardCommandBindingProvider, { binding: current,
      children: createElement(WorkflowExplorer, { catalog, client, startingWorkflow: "person-lookup" }) });
  }
  const show = (next?: typeof original) => act(async () => select(next));
  const held = Promise.withResolvers<Response>();
  const replaced = Promise.withResolvers<Response>();
  const signals: AbortSignal[] = [];
  const late: Response[] = [];
  const statuses: number[] = [];
  const requests: string[] = [];
  const send = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, init?: RequestInit) => {
    const request = typeof url !== "string" && "url" in url;
    const method = init?.method ?? (request ? url.method : "GET");
    requests.push([method, new URL(request ? url.url : url).pathname].join(" "));
    assert.ok(init?.signal);
    signals.push(init.signal);
    if (requests.length === 3) return held.promise;
    if (requests.length === 5) return replaced.promise;
    const response = await send(url, init);
    if (statuses.length < 2) late.push(response.clone());
    statuses.push(response.status);
    return response;
  });
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const region = () => document.querySelector('[aria-label="Workflow definition"]');
  const ready = () => region()?.getAttribute("aria-busy") !== "true" && region()?.querySelector("#run-options") || undefined;
  const retry = () => [...region()?.querySelectorAll("button") ?? []].find(button => button.textContent === "Retry");
  const successful = () => {
    assert.equal(document.querySelector('[aria-label="Explorer workflow"]')?.getAttribute("data-value"), "person-lookup");
    assert.equal(Boolean(retry()), false);
    assert.doesNotMatch(region()?.textContent ?? "", /Could not (load|refresh)/);
  };
  const reveal = async () => {
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  };
  try {
    await screen.mountSurface(client, createElement(TooltipProvider, null,
      createElement(Mounted)));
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
    assert.deepEqual(statuses, [200, 200]);
    successful();
    visibility.mockReturnValue("hidden");
    await act(async () => dropKeptResults(client));
    await reveal();
    assert.equal(requests.length, 3);
    await show();
    assert.equal(signals[2].aborted, true);
    await show(original);
    assert.equal(requests.length, 4);
    await relay.waitFor(ready, "fresh options after leaving during refresh");
    await act(async () => held.resolve(late[0]));
    successful();
    assert.ok(ready());
    await show();
    await show(original);
    assert.equal(requests.length, 4);
    successful();
    await act(async () => dropKeptResults(client));
    assert.equal(requests.length, 5);
    await show(changed);
    assert.equal(signals[4].aborted, true);
    await relay.waitFor(retry, "refusal for a different bootstrap descriptor");
    assert.equal(requests.length, 6);
    await act(async () => replaced.resolve(late[1]));
    assert.ok(retry());
    assert.equal(Boolean(ready()), false);
    visibility.mockReturnValue("hidden");
    await act(async () => dropKeptResults(client));
    assert.equal(requests.length, 6);
    await show(original);
    await relay.waitFor(ready, "current bootstrap after deferred replacement");
    await reveal();
    assert.equal(requests.length, 7);
    successful();
    await show(changed);
    await relay.waitFor(retry, "descriptor refusal before manual Retry");
    assert.equal(requests.length, 8);
    visibility.mockReturnValue("hidden");
    await act(async () => dropKeptResults(client));
    const button = retry();
    assert.ok(button);
    button.focus();
    await act(async () => button.click());
    assert.equal(requests.length, 9);
    await reveal();
    const returned = await relay.waitFor(retry, "Retry after a second refusal");
    assert.equal(document.activeElement === returned, true);
    assert.equal(requests.length, 9);
    assert.deepEqual(requests, Array(9).fill("GET /api/v1/explorer"));
    assert.deepEqual(relay.stored.writeAttempts(), []);
    assert.deepEqual(relay.stored.runs(), []);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    visibility.mockRestore();
    await screen.dispose();
  }
}, 180_000);

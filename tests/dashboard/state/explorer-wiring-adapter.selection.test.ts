// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { dropKeptResults } from "../../../src/dashboard/state/async-resource.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { useExplorerWiring } from "../../../src/dashboard/state/explorer-wiring-adapter.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { FIXTURE_BOOTSTRAP } from "../../support/fixtures/dashboard/fixture-bootstrap.js";
import { explorerQueryDeps, readFixtureExplorer } from "../../support/fixtures/explorer-seams.js";
import { FixtureCommandBinding } from "../../support/helpers/dashboard/command-binding.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const clock = manualClock(new Date("2026-08-09T12:00:00.000Z"));
const wire = readFixtureExplorer(explorerQueryDeps(clock, FIXTURE_BOOTSTRAP.descriptorHash));
const [first, second] = wire.workflows;

async function reveal() {
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
}

it.each(["picker", "version"])("ignores saved Retry after a same-resource Explorer %s change", async change => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const client = { workflowExplorer: vi.fn(async () => wire) };
  const root = createRoot(document.createElement("div"));
  const seen: ReturnType<typeof useExplorerWiring>[] = [];
  function Probe({ id, version }: { id: string; version?: number }) {
    seen.push(useExplorerWiring(client, id, version));
    return null;
  }
  const show = (id: string, version?: number) => act(async () => root.render(createElement(Probe, { id, version })));
  try {
    await show(first.id);
    const saved = seen.at(-1)!;
    assert.equal(saved.state.state, "ready");
    visibility.mockReturnValue("hidden");
    await act(async () => dropKeptResults(client));
    if (change === "picker") await show(second.id);
    else await show(first.id, first.version);
    assert.ok(seen.at(-1)?.resource === saved.resource);
    assert.equal(client.workflowExplorer.mock.calls.length, 1);
    await act(async () => { void saved.retry(); });
    assert.equal(client.workflowExplorer.mock.calls.length, 1);
    visibility.mockReturnValue("visible");
    await reveal();
    assert.equal(client.workflowExplorer.mock.calls.length, 2);
    const current = seen.at(-1)!;
    assert.ok(current.state.state === "ready");
    assert.deepEqual(current.state.spec, change === "picker" ? second.reviewSpec : first.reviewSpec);
    await act(async () => current.retry());
    assert.equal(client.workflowExplorer.mock.calls.length, 3);
  } finally {
    await act(async () => root.unmount());
    visibility.mockRestore();
  }
});

it.each(["first", "second"])("keeps simultaneous Explorer epochs registered when the %s reader leaves", async leaving => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const requests: { signal: AbortSignal; resolve: (response: Response) => void }[] = [];
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
    assert.equal(url, "http://fixture.test/api/v1/explorer");
    assert.ok(init?.signal);
    const pending = Promise.withResolvers<Response>();
    requests.push({ signal: init.signal, resolve: pending.resolve });
    return pending.promise;
  } });
  const container = document.createElement("div");
  const root = createRoot(container);
  function Probe() {
    const read = useExplorerWiring(client, first.id, first.version);
    return read.reading ? "reading" : read.state.state;
  }
  function show(nowIso: string, ...keys: string[]) {
    const children = keys.map(key => createElement(FixtureCommandBinding, {
      key, actorId: "local-operator", nowIso, children: createElement(Probe),
    }));
    return act(async () => root.render(createElement(DashboardClientProvider, { client, children })));
  }
  const next = "2026-08-09T13:00:00.000Z";
  const reset = () => act(async () => dropKeptResults(client));
  const aborted = () => requests.map(request => request.signal.aborted);
  try {
    await show("2026-08-09T12:00:00.000Z", "first", "second");
    assert.deepEqual(aborted(), [false, false]);
    visibility.mockReturnValue("hidden");
    await reset();
    assert.deepEqual(aborted(), [true, true]);
    await act(async () => {
      requests[0].resolve(Response.json(wire));
      requests[1].resolve(Response.json(wire));
    });
    assert.equal(container.textContent, "readingreading");
    visibility.mockReturnValue("visible");
    await reveal();
    assert.deepEqual(aborted(), [true, true, false, false]);
    await show(next, "first", "second");
    assert.deepEqual(aborted(), [true, true, true, true, false, false]);
    visibility.mockReturnValue("hidden");
    await reset();
    assert.deepEqual(aborted(), Array(6).fill(true));
    await show(next, leaving === "first" ? "second" : "first");
    await reset();
    assert.equal(requests.length, 6);
    visibility.mockReturnValue("visible");
    await reveal();
    await reveal();
    assert.equal(requests.length, 7);
    await act(async () => requests[6].resolve(Response.json(wire)));
    assert.equal(container.textContent, "ready");
    await act(async () => {
      for (const request of requests.slice(2, 6)) request.resolve(Response.json({ ...wire, workflows: [] }));
    });
    assert.equal(container.textContent, "ready");
    await reset();
    assert.equal(requests.length, 8);
    await show(next);
    assert.equal(requests[7].signal.aborted, true);
    await reset();
    await reveal();
    await act(async () => requests[7].resolve(Response.json(wire)));
    assert.equal(requests.length, 8);
    assert.equal(container.textContent, "");
  } finally {
    await act(async () => root.unmount());
    visibility.mockRestore();
  }
});

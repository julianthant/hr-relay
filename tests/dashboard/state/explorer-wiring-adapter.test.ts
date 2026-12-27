// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { formatErrorCatalogFailure } from "../../../src/models/failures/error-catalog.js";
import type { WorkflowExplorerWire } from "../../../src/models/dashboard/explorer.js";
import { FingerprintSchema } from "../../../src/rules/identity/ids.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import { explorerQueryDeps, readFixtureExplorer } from "../../support/fixtures/explorer-seams.js";
import { useExplorerWiring } from "../../../src/dashboard/state/explorer-wiring-adapter.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider, DashboardCommandBindingProvider } from "../../../src/dashboard/state/client-context.js";
import { dropKeptResults } from "../../../src/dashboard/state/async-resource.js";
import { FIXTURE_BOOTSTRAP } from "../../support/fixtures/dashboard/fixture-bootstrap.js";
import { FixtureCommandBinding } from "../../support/helpers/dashboard/command-binding.js";
import { commandBindingFixture } from "../../support/helpers/dashboard/run-wiring-logs-harness.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
const wire = readFixtureExplorer(explorerQueryDeps(manualClock(new Date("2026-08-09T12:00:00.000Z")), FingerprintSchema.parse("d".repeat(64))));
const served = wire.workflows.find(workflow => workflow.id === "person-lookup")!;

it("serves the review spec of the workflow at its registered version", async () => {
  const client = { workflowExplorer: async () => wire };
  let seen: ReturnType<typeof useExplorerWiring> | undefined;
  function Probe() { seen = useExplorerWiring(client, served.id, served.version); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Probe)));
    assert.ok(seen?.state.state === "ready");
    assert.deepEqual(seen.state.spec, served.reviewSpec);
  } finally { await act(async () => root.unmount()); }
});

it("reopening Explorer under the same descriptor hash displays the loaded workflow without a request", async () => {
  let requests = 0;
  const client = createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url) => {
    assert.equal(url, "http://fixture.test/api/v1/explorer");
    requests += 1;
    return Response.json({ ...wire, descriptorHash: FIXTURE_BOOTSTRAP.descriptorHash });
  } });
  const container = document.createElement("div");
  const root = createRoot(container);
  let version = served.version;
  function Probe() {
    const { state } = useExplorerWiring(client, served.id, version);
    return createElement("span", null, state.state);
  }
  const render = (open: boolean) => act(async () => root.render(createElement(DashboardClientProvider, { client,
    children: createElement(FixtureCommandBinding, { actorId: "local-operator", children: open ? createElement(Probe) : null }),
  })));
  try {
    await render(true);
    assert.equal(container.textContent, "ready");
    assert.equal(requests, 1);
    await render(false);
    await render(true);
    assert.equal(container.textContent, "ready");
    assert.equal(requests, 1);
    await act(async () => dropKeptResults(client));
    assert.equal(container.textContent, "ready");
    assert.equal(requests, 2, "reset revalidates the still-mounted definition");
    await render(false);
    version += 1;
    await render(true);
    assert.equal(requests, 3, "a cached version mismatch forces one fresh read");
    assert.equal(container.textContent, "refused");
  } finally { await act(async () => root.unmount()); }
});

it("invalidates settled and pending requests across workflow and client A -> B -> A", async () => {
  const pending: { resolve: (wire: WorkflowExplorerWire) => void; reject: (error: unknown) => void }[] = [];
  const makeClient = () => ({ workflowExplorer: () => new Promise<WorkflowExplorerWire>((resolve, reject) => pending.push({ resolve, reject })) });
  const a = makeClient(), b = makeClient();
  const seen: ReturnType<typeof useExplorerWiring>[] = [];
  function Probe({ client, id, version }: { client: typeof a; id?: string; version?: number }) { seen.push(useExplorerWiring(client, id, version)); return null; }
  const root = createRoot(document.createElement("div"));
  const render = async (client: typeof a, id?: string, version?: number) => { await act(async () => root.render(createElement(Probe, { client, id, version }))); };
  try {
    await render(a); assert.equal(pending.length, 0);
    await render(a, served.id); await act(async () => pending[0].resolve(wire)); assert.equal(seen.at(-1)?.state.state, "ready");
    const start = seen.length;
    await render(b, served.id); assert.ok(seen.slice(start).every(value => value.state.state === "loading"));
    await render(a, "missing-workflow");
    await render(a, served.id);
    assert.equal(pending.length, 3, "a workflow change reads nothing; only the client change did");
    await act(async () => { pending[1].reject(new Error("old client")); pending[2].resolve(wire); });
    assert.equal(seen.at(-1)?.state.state, "ready");
    await render(a, served.id, served.version + 1);
    assert.equal(seen.at(-1)?.state.state, "loading");
    await act(async () => pending[3].resolve(wire)); assert.equal(seen.at(-1)?.state.state, "refused");
  } finally { await act(async () => root.unmount()); }
});

it("maps a failed read to the shared dashboard read catalog text and reads again on retry", async () => {
  const root = createRoot(document.createElement("div"));
  const evidence = new Error("fixture read failed");
  let calls = 0;
  const client = { workflowExplorer: async () => { if (++calls === 1) throw evidence; return wire; } };
  let result: ReturnType<typeof useExplorerWiring> | undefined;
  function Probe() { result = useExplorerWiring(client, served.id); return null; }
  try {
    await act(async () => root.render(createElement(Probe)));
    const failed = result?.state;
    assert.ok(failed?.state === "refused");
    assert.equal(failed.failure.code, "DASHBOARD_READ_FAILED");
    assert.equal(failed.evidence, evidence);
    assert.equal(formatErrorCatalogFailure(failed.failure).text, "This could not load. Try again.");
    await act(async () => result?.retry());
    assert.equal(calls, 2);
    assert.equal(result?.state.state, "ready");
  } finally { await act(async () => root.unmount()); }
});

it("keeps the retained spec when a refresh fails", async () => {
  let calls = 0;
  const held = Promise.withResolvers<WorkflowExplorerWire>();
  const client = { workflowExplorer: () => ++calls === 1 ? Promise.resolve(wire) : held.promise };
  const seen: ReturnType<typeof useExplorerWiring>[] = [];
  function Probe() { seen.push(useExplorerWiring(client, served.id)); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Probe)));
    await act(async () => root.render(null)); seen.length = 0;
    await act(async () => root.render(createElement(Probe)));
    assert.equal(calls, 2); assert.ok(seen.every(value => value.state.state === "ready"));
    const evidence = new Error("synthetic refresh rejected");
    await act(async () => held.reject(evidence));
    const failed = seen.at(-1)?.state; assert.ok(failed?.state === "refused");
    assert.deepEqual(failed.previous, served.reviewSpec); assert.equal(failed.evidence, evidence);
  } finally { act(() => root.unmount()); }
});

it("aborts the unfinished explorer read when its section is left", async () => {
  const signals: (AbortSignal | undefined)[] = [];
  const client = { workflowExplorer: (signal?: AbortSignal) => { signals.push(signal); return new Promise<WorkflowExplorerWire>(() => undefined); } };
  function Probe() { useExplorerWiring(client, served.id); return null; }
  const root = createRoot(document.createElement("div"));
  await act(async () => root.render(createElement(Probe)));
  assert.equal(signals.length, 1); assert.equal(signals[0]?.aborted, false);
  await act(async () => root.unmount());
  assert.equal(signals[0]?.aborted, true);
});

it("joins hidden catalog mismatches and resets in one fresh read for the latest version", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const calls: boolean[] = [];
  const client = { workflowExplorer: async (_signal?: AbortSignal, options?: { refresh?: boolean }) => {
    calls.push(options?.refresh === true);
    return wire;
  } };
  const rootContainer = document.createElement("div");
  const root = createRoot(rootContainer);
  function Probe({ version }: { version: number }) {
    const { state, retry } = useExplorerWiring(client, served.id, version);
    return createElement("button", { onClick: retry }, state.state);
  }
  const render = (version: number) => act(async () => root.render(createElement(Probe, { version })));
  const wake = () => act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  try {
    await render(served.version);
    visibility.mockReturnValue("hidden");
    await render(served.version + 1);
    await act(async () => dropKeptResults(client));
    await render(served.version + 2);
    await act(async () => dropKeptResults(client));
    await wake();
    assert.deepEqual(calls, [true]);
    visibility.mockReturnValue("visible");
    await wake();
    await wake();
    assert.deepEqual(calls, [true, true]);
    const button = rootContainer.querySelector("button");
    assert.ok(button);
    assert.equal(button.textContent, "refused");
    visibility.mockReturnValue("hidden");
    await act(async () => dropKeptResults(client));
    await act(async () => button.click());
    assert.deepEqual(calls, [true, true, true]);
    visibility.mockReturnValue("visible");
    await wake();
    assert.equal(calls.length, 3);
    await render(served.version);
    assert.equal(button.textContent, "ready");
  } finally {
    await act(async () => root.unmount());
    visibility.mockRestore();
  }
});

it("aborts superseded Explorer reads and removes hidden wakes on deselection, replacement and disposal", async () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const signals: AbortSignal[] = [];
  const late = Promise.withResolvers<WorkflowExplorerWire>();
  const client = { workflowExplorer: (signal?: AbortSignal) => {
    assert.ok(signal);
    signals.push(signal);
    return late.promise;
  } };
  const other = { ...client };
  const root = createRoot(document.createElement("div"));
  function Probe({ owner, id }: { owner: typeof client; id?: string }) {
    return useExplorerWiring(owner, id).state.state;
  }
  const render = (owner: typeof client, id?: string) => act(async () => root.render(createElement(Probe, { owner, id })));
  const reveal = async () => {
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  };
  try {
    await render(client, served.id);
    await act(async () => dropKeptResults(client));
    assert.deepEqual(signals.map(signal => signal.aborted), [true, false]);
    await render(client);
    assert.equal(signals[1].aborted, true);
    await render(client, served.id);
    await render(other, served.id);
    assert.deepEqual(signals.map(signal => signal.aborted), [true, true, true, false]);
    visibility.mockReturnValue("hidden");
    await act(async () => dropKeptResults(other));
    await render(other);
    await reveal();
    assert.equal(signals.length, 4);
    await render(other, served.id);
    visibility.mockReturnValue("hidden");
    await act(async () => dropKeptResults(other));
    await render(client);
    await reveal();
    assert.equal(signals.length, 5);
    await render(client, served.id);
    visibility.mockReturnValue("hidden");
    await act(async () => dropKeptResults(client));
    await act(async () => root.render(null));
    await reveal();
    await act(async () => late.resolve(wire));
    assert.equal(signals.length, 6);
    assert.ok(signals.every(signal => signal.aborted));
  } finally {
    await act(async () => root.unmount());
    visibility.mockRestore();
  }
});

it.each(["first", "second"])("keeps one Explorer refresh alive when the %s reader leaves", async leaving => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const added = vi.spyOn(document, "addEventListener");
  const removed = vi.spyOn(document, "removeEventListener");
  const pending = Promise.withResolvers<WorkflowExplorerWire>();
  const signals: AbortSignal[] = [];
  const client = { workflowExplorer: (signal?: AbortSignal) => {
    assert.ok(signal);
    signals.push(signal);
    return signals.length === 1 ? Promise.resolve(wire) : pending.promise;
  } };
  const container = document.createElement("div");
  const root = createRoot(container);
  function Probe() {
    const { state, reading } = useExplorerWiring(client, served.id, served.version);
    return reading ? "reading" : state.state;
  }
  const render = (...keys: string[]) => act(async () => root.render(keys.map(key => createElement(Probe, { key }))));
  const reveal = () => act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  try {
    await render("first", "second");
    assert.equal(container.textContent, "readyready");
    assert.equal(signals.length, 1);
    visibility.mockReturnValue("hidden");
    await act(async () => dropKeptResults(client));
    await act(async () => dropKeptResults(client));
    assert.equal(signals.length, 1);
    const wakes = added.mock.calls.filter(([name]) => name === "visibilitychange");
    assert.equal(wakes.length, 1);
    visibility.mockReturnValue("visible");
    await reveal();
    await reveal();
    assert.equal(removed.mock.calls.some(([name, listener]) => name === "visibilitychange" && listener === wakes[0][1]), true);
    await render(leaving === "first" ? "second" : "first");
    assert.equal(signals.length, 2);
    assert.equal(signals[1].aborted, false);
    assert.equal(container.textContent, "reading");
    await act(async () => pending.resolve({ ...wire, workflows: [] }));
    assert.equal(container.textContent, "unavailable");
    assert.equal(signals.length, 2);
    visibility.mockReturnValue("hidden");
    await act(async () => dropKeptResults(client));
    await render();
    visibility.mockReturnValue("visible");
    await reveal();
    assert.equal(signals.length, 2);
    assert.equal(removed.mock.calls.filter(([name]) => name === "visibilitychange").length, 2);
  } finally {
    await act(async () => root.unmount());
    added.mockRestore();
    removed.mockRestore();
    visibility.mockRestore();
  }
});

it.each(["client", "authority"])("keeps Retry and reset ownership across a shared Explorer %s switch", async change => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const pending = Promise.withResolvers<Response>();
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  const response = () => Response.json({ ...wire, descriptorHash: FIXTURE_BOOTSTRAP.descriptorHash });
  function makeClient(label: string) {
    return createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => {
      assert.equal(url, "http://fixture.test/api/v1/explorer");
      assert.ok(init?.signal);
      signals.push(init.signal);
      calls.push(label);
      return calls.length === 2 ? pending.promise : response();
    } });
  }
  const a = makeClient("A");
  const b = change === "client" ? makeClient("B") : a;
  const next = b === a ? "A" : "B";
  const { binding } = commandBindingFixture();
  function bind(client: typeof a, descriptorHash: typeof FIXTURE_BOOTSTRAP.descriptorHash) {
    const epoch = { client, bootstrap: { ...binding.authority.epoch.bootstrap, descriptorHash } };
    const request = { ...binding.authority.dayState.request, client, epoch };
    return { ...binding, authority: { ...binding.authority, epoch, dayState: { ...binding.authority.dayState, request } },
      scope: { ...binding.scope, client, authority: epoch, dayRequest: request } };
  }
  const original = bind(a, FIXTURE_BOOTSTRAP.descriptorHash);
  const changed = bind(b, FingerprintSchema.parse(FIXTURE_BOOTSTRAP.descriptorHash.startsWith("a") ? "b".repeat(64) : "a".repeat(64)));
  const seen = new Map<string, ReturnType<typeof useExplorerWiring>>();
  function Probe({ id, client }: { id: string; client: typeof a }) {
    const read = useExplorerWiring(client, served.id, served.version);
    seen.set(id, read);
    return read.state.state;
  }
  const container = document.createElement("div");
  const root = createRoot(container);
  function reader(id: string, current: typeof original) {
    const client = current.authority.epoch.client;
    return createElement(DashboardClientProvider, { key: id, client, children: createElement(DashboardCommandBindingProvider,
      { binding: current, children: createElement(Probe, { id, client }) }) });
  }
  const show = (current?: typeof original, peer = true) => act(async () => root.render([
    current && reader("moving", current), peer && reader("peer", original),
  ]));
  const reveal = async () => {
    visibility.mockReturnValue("visible");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  };
  try {
    await show(original);
    assert.equal(container.textContent, "readyready");
    const first = seen.get("moving")!;
    assert.ok(first.resource === seen.get("peer")?.resource);
    await show(changed);
    await act(async () => { void first.retry(); });
    assert.deepEqual(calls, ["A", next]);
    assert.equal(signals[1].aborted, false);
    await act(async () => pending.resolve(response()));
    assert.equal(container.textContent, "refusedready");
    assert.equal(seen.get("moving")?.workflows, undefined);
    visibility.mockReturnValue("hidden");
    await act(async () => dropKeptResults(b));
    await act(async () => { void first.retry(); });
    assert.deepEqual(calls, ["A", next]);
    await show(original);
    assert.ok(first.resource === seen.get("moving")?.resource);
    await act(async () => dropKeptResults(a));
    await act(async () => { void first.retry(); });
    assert.deepEqual(calls, ["A", next]);
    await reveal();
    assert.deepEqual(calls, ["A", next, "A"]);
    assert.equal(container.textContent, "readyready");
    await show(changed);
    assert.equal(container.textContent, "refusedready");
    visibility.mockReturnValue("hidden");
    await act(async () => dropKeptResults(a));
    await show(undefined);
    await reveal();
    assert.deepEqual(calls, ["A", next, "A", next, "A"]);
    assert.equal(container.textContent, "ready");
    await act(async () => dropKeptResults(a));
    assert.equal(calls.length, 6);
    await show(original);
    await show(changed);
    visibility.mockReturnValue("hidden");
    await act(async () => dropKeptResults(a));
    await show(changed, false);
    await act(async () => dropKeptResults(b));
    await act(async () => { void first.retry(); });
    assert.deepEqual(calls.slice(6), [next]);
    await reveal();
    assert.deepEqual(calls.slice(6), [next, next]);
    assert.equal(container.textContent, "refused");
    await show(undefined, false);
    await reveal();
    assert.equal(calls.length, 8);
  } finally {
    visibility.mockRestore();
    await act(async () => root.unmount());
  }
});

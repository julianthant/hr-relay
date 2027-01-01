// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { it, vi } from "vitest";
import { ActorIdSchema } from "../../../src/rules/identity/ids.js";
import type { FrontendBootstrapWire } from "../../../src/models/dashboard/bootstrap.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { createShellQueries } from "../../../src/dashboard/client/queries/shell-queries.js";
import { dayStreamPath, withDayStreamPrestart } from "../../../src/dashboard/client/subscriptions/day-stream-prestart.js";
import { createDashboardTransport, type SseMessage } from "../../../src/dashboard/client/transport.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { STARTUP_READ_DEADLINE_MS, useBootstrap } from "../../../src/dashboard/state/use-bootstrap.js";
import { FIXTURE_BOOTSTRAP } from "../../support/fixtures/dashboard/fixture-bootstrap.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

it("never renders a previous client's bootstrap and ignores superseded A -> B -> A replies", async () => {
  const pending: ((value: FrontendBootstrapWire) => void)[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const makeClient = (): DashboardClient => ({
    bootstrap: (signal?: AbortSignal) => {
      signals.push(signal);
      return new Promise<FrontendBootstrapWire>(resolve => pending.push(resolve));
    },
  }) as DashboardClient;
  const a = makeClient(), b = makeClient();
  const seen: ReturnType<typeof useBootstrap>["resource"][] = [];
  function Probe() {
    seen.push(useBootstrap().resource);
    return null;
  }
  const root = createRoot(document.createElement("div"));
  const render = async (client: DashboardClient) => { await act(async () => { root.render(createElement(DashboardClientProvider, { client, children: createElement(Probe) })); }); };
  try {
    await render(a);
    await act(async () => { pending[0](FIXTURE_BOOTSTRAP); });
    assert.equal(seen.at(-1)?.state, "loaded");
    const start = seen.length;
    await render(b);
    assert.equal(signals[0]?.aborted, true);
    assert.ok(seen.slice(start).every(resource => resource.state === "loading"));
    await render(a);
    assert.equal(signals[1]?.aborted, true);
    assert.equal(signals[2]?.aborted, false);
    await act(async () => { pending[1]({ ...FIXTURE_BOOTSTRAP, actor: { ...FIXTURE_BOOTSTRAP.actor, id: ActorIdSchema.parse("other-operator") } }); });
    assert.equal(seen.at(-1)?.state, "loading");
    await act(async () => { pending[2](FIXTURE_BOOTSTRAP); });
    assert.deepEqual(seen.at(-1), { state: "loaded", value: FIXTURE_BOOTSTRAP });
  } finally { await act(async () => root.unmount()); }
});

it("does not read selected bootstrap before explicit public session admission", async () => {
  let calls = 0;
  const client = { bootstrap: async () => { calls++; return FIXTURE_BOOTSTRAP; } } as DashboardClient;
  const root = createRoot(document.createElement("div"));
  let state!: ReturnType<typeof useBootstrap>["resource"];
  const current = () => state;
  function Probe({ enabled }: { enabled: boolean }) {
    state = useBootstrap(undefined, enabled).resource;
    return null;
  }
  const render = async (enabled: boolean) => { await act(async () => root.render(createElement(DashboardClientProvider,
    { client, children: createElement(Probe, { enabled }) }))); };
  try {
    await render(false); assert.equal(calls, 0); assert.equal(current().state, "loading");
    await render(true); assert.equal(calls, 1); assert.equal(current().state, "loaded");
    await render(false); assert.equal(calls, 1); assert.equal(current().state, "loading");
  } finally { await act(async () => root.unmount()); }
});

it.each(["unclaimed", "claimed"])("aborts the stalled bootstrap GET with a %s day stream at the startup deadline", async ownership => {
  const day = "2026-08-03";
  const baseUrl = "http://fixture.test";
  const signals: (AbortSignal | null | undefined)[] = [];
  const streams: { send: (message: SseMessage) => void; closed: boolean }[] = [];
  const transport = withDayStreamPrestart({
    ...createDashboardTransport({ baseUrl }),
    requestJson(path, init) {
      assert.equal(path, "/api/v1/bootstrap");
      signals.push(init?.signal);
      return new Promise<unknown>(() => undefined);
    },
    openStream(_path, options) {
      const stream = { send: options.onMessage, closed: false };
      streams.push(stream);
      const done = Promise.withResolvers<void>();
      return { done: done.promise, close() { stream.closed = true; done.resolve(); } };
    },
  }, () => day);
  const client = { ...createDashboardClient({ baseUrl }), ...createShellQueries(transport) };
  const seen: ReturnType<typeof useBootstrap>["resource"][] = [];
  function Probe() {
    seen.push(useBootstrap().resource);
    return null;
  }
  const messages: string[] = [];
  const claim = () => transport.openStream(dayStreamPath(day), { onMessage: message => messages.push(message.data) });
  const root = createRoot(document.createElement("div"));
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client, children: createElement(Probe) })));
    streams[0].send({ data: "buffered" });
    const claimed = ownership === "claimed" ? claim() : undefined;
    await act(async () => { await vi.advanceTimersByTimeAsync(STARTUP_READ_DEADLINE_MS - 1); });
    assert.equal(seen.at(-1)?.state, "loading");
    assert.equal(streams[0].closed, false);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    assert.equal(seen.at(-1)?.state, "failed");
    assert.equal(streams[0].closed, ownership === "unclaimed");
    const handle = claimed ?? claim();
    await Promise.resolve();
    streams.at(-1)?.send({ data: "live" });
    assert.deepEqual(messages, claimed ? ["buffered", "live"] : ["live"]);
    assert.equal(streams.length, claimed ? 1 : 2);
    assert.equal(signals[0]?.aborted, true);
    handle.close();
  } finally {
    vi.useRealTimers();
    await act(async () => root.unmount());
  }
});

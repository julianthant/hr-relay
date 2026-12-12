// @vitest-environment jsdom

import assert from "node:assert/strict";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, it } from "vitest";
import type { DashboardClient, SubscriptionState } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { subscribeRunData } from "../../../src/dashboard/state/run-data-changes.js";
import { KEPT_DAYS_LIMIT, useDashboardDay, type DashboardDayState } from "../../../src/dashboard/state/use-dashboard-day.js";
import { DashboardDayWireSchema, type DashboardDayWire } from "../../../src/models/dashboard/projection.js";
import { FIXTURE_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-queue.js";
import { EMPTY_DAY, EMPTY_DAY_DATE as DAY } from "../../support/fixtures/dashboard/fixture-empty-day.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let mounted: Root | undefined;
afterEach(async () => {
  await act(async () => mounted?.unmount());
  mounted = undefined;
});

describe("useDashboardDay — the last known day first", () => {
  const OTHER_DAY = "2026-08-04";
  const frame = (day: string, cursor: string): DashboardDayWire => DashboardDayWireSchema.parse({ ...EMPTY_DAY, day, snapshotCursor: cursor, monthCounts: [{ day, count: 0 }] });

  async function mountDays() {
    const subscriptions: { input: Parameters<DashboardClient["subscribeDay"]>[0]; closed: boolean }[] = [];
    const client = { subscribeDay: (input: Parameters<DashboardClient["subscribeDay"]>[0]) => {
      const entry = { input, closed: false };
      subscriptions.push(entry);
      return { close: () => { entry.closed = true; } };
    } } as DashboardClient;
    const renders: { day: string; state: DashboardDayState }[] = [];
    let duringRender: (() => void) | undefined;
    function Probe({ day, epoch }: { day: string; epoch: object }) {
      renders.push({ day, state: useDashboardDay(day, epoch, "local-operator") });
      const during = duringRender; duringRender = undefined; during?.();
      return null;
    }
    const root = createRoot(document.createElement("div"));
    mounted = root;
    const epoch = {};
    const show = async (day: string, currentEpoch: object = epoch) => {
      const from = renders.length;
      await act(async () => root.render(createElement(DashboardClientProvider, { client, children: createElement(Probe, { day, epoch: currentEpoch }) })));
      return renders[from];
    };
    const serve = async (index: number, day: DashboardDayWire) => { await act(async () => subscriptions[index].input.onDay(day)); };
    const state = async (index: number, connection: SubscriptionState) => { await act(async () => subscriptions[index].input.onState(connection)); };
    return { client, subscriptions, renders, show, serve, state, latest: () => renders.at(-1)!.state, beforeCleanup: (act: () => void) => { duringRender = act; } };
  }

  it("renders a returning day's kept frame in the switch's first render, then the fresh frame", async () => {
    const h = await mountDays();
    await h.show(DAY);
    const first = frame(DAY, "pc:1");
    await h.serve(0, first);
    await h.show(OTHER_DAY);
    assert.deepEqual(h.latest().day, { state: "loading" });
    await h.serve(1, frame(OTHER_DAY, "pc:2"));
    const back = await h.show(DAY);
    assert.ok(back);
    assert.equal(back.day, DAY);
    assert.equal(back.state.day.state, "loading");
    assert.deepEqual(back.state.day.state === "loading" ? back.state.day.kept : undefined, { value: first, at: "pc:1" });
    const fresh = frame(DAY, "pc:3");
    await h.serve(2, fresh);
    const day = h.latest().day;
    assert.equal(day.state, "loaded");
    assert.equal(day.state === "loaded" ? day.value : undefined, fresh);
  });

  it("keeps a changed day at the change's cursor, so a return after an SSE change shows it at that position", async () => {
    const h = await mountDays();
    await h.show(DAY);
    const first = frame(DAY, "pc:1");
    await h.serve(0, first);
    const changed = { ...first, queueSurfaces: [] };
    await act(async () => h.subscriptions[0].input.onDay(changed, "pc:4"));
    await h.show(OTHER_DAY);
    const back = await h.show(DAY);
    assert.deepEqual(back?.state.day.state === "loading" ? back.state.day.kept : undefined, { value: changed, at: "pc:4" });
  });

  it("never paints a superseded day's response", async () => {
    const h = await mountDays();
    await h.show(DAY);
    await h.show(OTHER_DAY);
    assert.equal(h.subscriptions[0].closed, true);
    const count = h.renders.length;
    await h.serve(0, frame(DAY, "pc:1"));
    assert.equal(h.renders.length, count);
    assert.deepEqual(h.latest().day, { state: "loading" });
    await h.show(DAY);
    assert.deepEqual(h.latest().day, { state: "loading" });
  });

  it("keeps a refreshed day on screen as display only until the fresh frame lands", async () => {
    const h = await mountDays();
    await h.show(DAY);
    const first = frame(DAY, "pc:1");
    await h.serve(0, first);
    await act(async () => h.latest().refresh());
    const day = h.latest().day;
    assert.equal(day.state, "loading");
    assert.equal(day.state === "loading" ? day.kept?.value : undefined, first);
  });

  it("keeps nothing a superseded stream delivers between the next render and its cleanup", async () => {
    const h = await mountDays();
    await h.show(DAY);
    const first = frame(DAY, "pc:1");
    await h.serve(0, first);
    h.beforeCleanup(() => h.subscriptions[0].input.onDay(frame(DAY, "pc:9")));
    await h.show(OTHER_DAY);
    assert.equal(h.subscriptions[0].closed, true);
    const back = await h.show(DAY);
    assert.equal(back?.state.day.state === "loading" ? back.state.day.kept?.at : undefined, "pc:1");
  });

  it("forgets every kept frame on a stream reset before the request's first frame", async () => {
    const h = await mountDays();
    await h.show(DAY);
    await h.serve(0, frame(DAY, "pc:1"));
    await h.show(OTHER_DAY);
    await h.state(1, { state: "live" });
    await h.state(1, { state: "connecting" });
    const back = await h.show(DAY);
    assert.deepEqual(back?.state.day, { state: "loading" });
  });

  it("forgets every kept frame on a stream reset", async () => {
    const h = await mountDays();
    await h.show(DAY);
    await h.serve(0, frame(DAY, "pc:1"));
    await h.state(0, { state: "live" });
    await h.show(OTHER_DAY);
    await h.serve(1, frame(OTHER_DAY, "pc:2"));
    await h.state(1, { state: "connecting" });
    assert.deepEqual(h.latest().day, { state: "loading" });
    const back = await h.show(DAY);
    assert.deepEqual(back?.state.day, { state: "loading" });
  });

  it("names a new stream on each reset, and keeps it across frames and state changes in between", async () => {
    const h = await mountDays();
    await h.show(DAY);
    await h.serve(0, frame(DAY, "pc:1"));
    const before = h.latest().stream;
    assert.ok(before);
    await h.state(0, { state: "live" });
    await h.serve(0, frame(DAY, "pc:2"));
    assert.equal(h.latest().stream, before, "frames on one stream share it");
    await h.state(0, { state: "connecting" });
    const after = h.latest().stream;
    assert.ok(after);
    assert.notEqual(after, before, "a reset names a new stream");
    await h.serve(0, frame(DAY, "pc:3"));
    assert.equal(h.latest().stream, after);
  });

  it("keeps nothing across a new sign-in epoch", async () => {
    const h = await mountDays();
    await h.show(DAY);
    await h.serve(0, frame(DAY, "pc:1"));
    const next = await h.show(DAY, {});
    assert.deepEqual(next?.state.day, { state: "loading" });
  });

  it("bounds the kept days", async () => {
    const h = await mountDays();
    const days = Array.from({ length: KEPT_DAYS_LIMIT + 1 }, (_, index) => `2026-07-${String(index + 1).padStart(2, "0")}`);
    for (const [index, day] of days.entries()) {
      await h.show(day);
      await h.serve(index, frame(day, `pc:${index + 1}`));
    }
    const oldest = await h.show(days[0]);
    assert.deepEqual(oldest?.state.day, { state: "loading" });
    const newest = await h.show(days[1]);
    assert.equal(newest?.state.day.state === "loading" ? newest.state.day.kept?.at : undefined, "pc:2");
  });

  it("compares kept Queue frames and invalidates an evicted day's run data on return", async () => {
    const h = await mountDays();
    const days = Array.from({ length: KEPT_DAYS_LIMIT + 1 }, (_, index) => `2026-07-${String(index + 1).padStart(2, "0")}`);
    const [first, second] = FIXTURE_DAY_WIRE.queueSurfaces; assert.ok(first && second);
    const original = (day: string) => ({ ...frame(day, "pc:1"), monthCounts: [], queueSurfaces: [first, second] });
    const changed = (day: string): DashboardDayWire => ({ ...original(day),
      queueSurfaces: [second, { ...first, status: first.status === "failed" ? "done" : "failed" }] });
    for (const [index, day] of days.slice(0, KEPT_DAYS_LIMIT).entries()) {
      await h.show(day);
      await h.serve(index, original(day));
    }

    const [retained, evicted] = days;
    await h.show(retained);
    const next = days[KEPT_DAYS_LIMIT];
    await h.show(next);
    await h.serve(KEPT_DAYS_LIMIT + 1, original(next));
    await h.show(retained);
    const keptReport = { from: retained, to: retained, version: 0 };
    const evictedReport = { from: evicted, to: evicted, version: 0 };
    const stopKept = subscribeRunData(h.client, keptReport, () => undefined);
    const stopEvicted = subscribeRunData(h.client, evictedReport, () => undefined);
    try {
      await h.serve(KEPT_DAYS_LIMIT + 2, { ...original(retained), queueSurfaces: [second, first] });
      assert.equal(keptReport.version, 0);
      await h.serve(KEPT_DAYS_LIMIT + 2, changed(retained));
      assert.ok(keptReport.version > 0);
      assert.equal(evictedReport.version, 0);
      await h.show(evicted);
      assert.deepEqual(h.latest().day, { state: "loading" });
      await h.serve(KEPT_DAYS_LIMIT + 3, changed(evicted));
      assert.ok(evictedReport.version > 0);
    } finally {
      stopKept();
      stopEvicted();
    }
  });
});

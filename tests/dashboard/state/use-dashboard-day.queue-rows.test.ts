// @vitest-environment jsdom

import assert from "node:assert/strict";
import { act, createElement, StrictMode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, it } from "vitest";
import type { DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { useDashboardDay, type DashboardDayState, type QueueRowSignal } from "../../../src/dashboard/state/use-dashboard-day.js";
import type { DashboardDayWire } from "../../../src/models/dashboard/projection.js";
import { FIXTURE_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-queue.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let mounted: Root | undefined;
afterEach(async () => {
  await act(async () => mounted?.unmount());
  mounted = undefined;
});

type Signals = { readonly signals: QueueRowSignal[]; readonly late: QueueRowSignal[]; unsubscribe: () => void; subscribeLate: () => void };

function queueRowWorld(strict: boolean) {
  const days: ((frame: DashboardDayWire) => void)[] = [];
  const client = { subscribeDay: (input: { onDay: (frame: DashboardDayWire) => void }) => {
    days.push(input.onDay);
    return { close: () => undefined, select: () => undefined };
  } } as unknown as DashboardClient;
  const seen: Signals[] = [];
  function Child({ subscribe }: { subscribe: DashboardDayState["subscribeQueueRows"] }) {
    useEffect(() => {
      let stop: () => void = () => undefined;
      const watch: Signals = { signals: [], late: [], unsubscribe: () => stop(), subscribeLate: () => { subscribe(signal => watch.late.push(signal)); } };
      seen.push(watch);
      stop = subscribe(signal => watch.signals.push(signal));
    }, [subscribe]);
    return null;
  }
  function Watcher({ day }: { day: string | undefined }) {
    return createElement(Child, { subscribe: useDashboardDay(day).subscribeQueueRows });
  }
  const root = createRoot(document.createElement("div"));
  mounted = root;
  const render = (day: string | undefined) => {
    const tree = createElement(DashboardClientProvider, { client, children: createElement(Watcher, { day }) });
    return act(async () => root.render(strict ? createElement(StrictMode, null, tree) : tree));
  };
  return { render, seen, deliver: (frame: DashboardDayWire) => act(async () => { for (const onDay of days) onDay(frame); }),
    unmount: () => act(async () => { root.unmount(); mounted = undefined; }) };
}

it.each(["replaced", "unmounted"] as const)("retires a request without a day when it is %s", async ending => {
  const world = queueRowWorld(false);
  await world.render(undefined);
  const watch = world.seen.at(-1);
  assert.ok(watch);
  if (ending === "replaced") await world.render(FIXTURE_DAY_WIRE.day);
  else await world.unmount();
  assert.deepEqual(watch.signals, ["retired"]);
  watch.subscribeLate();
  assert.deepEqual(watch.late, ["retired"]);
});

it("stops delivering queue row signals after unsubscribe", async () => {
  const world = queueRowWorld(false);
  await world.render(FIXTURE_DAY_WIRE.day);
  const watch = world.seen.at(-1);
  assert.ok(watch);
  await world.deliver(FIXTURE_DAY_WIRE);
  assert.deepEqual(watch.signals, ["row"]);
  watch.unsubscribe();
  await world.deliver(FIXTURE_DAY_WIRE);
  assert.deepEqual(watch.signals, ["row"]);
});

it("keeps a watch attached through StrictMode effect replay of the same request", async () => {
  const world = queueRowWorld(true);
  await world.render(FIXTURE_DAY_WIRE.day);
  await world.deliver(FIXTURE_DAY_WIRE);
  const watch = world.seen.at(-1);
  assert.ok(watch);
  assert.equal(watch.signals.includes("retired"), false);
  assert.equal(watch.signals.at(-1), "row");
  watch.subscribeLate();
  assert.deepEqual(watch.late, []);
});

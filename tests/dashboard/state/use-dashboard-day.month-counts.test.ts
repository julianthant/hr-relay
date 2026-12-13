// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { DashboardClientError } from "../../../src/dashboard/client/errors.js";
import { createDashboardClient, type DashboardClient } from "../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../src/dashboard/state/client-context.js";
import { useDashboardDay, type DashboardDayState } from "../../../src/dashboard/state/use-dashboard-day.js";
import { FIXTURE_DAY_WIRE } from "../../support/fixtures/dashboard/fixture-queue.js";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

it.each(["pending", "ready", "unavailable"] as const)("keeps %s month counts only while the day is retained", async status => {
  const subscriptions: Parameters<DashboardClient["subscribeDay"]>[0][] = [];
  const client: DashboardClient = {
    ...createDashboardClient({ baseUrl: "http://fixture.test" }),
    subscribeDay(input) {
      subscriptions.push(input);
      return { select: () => undefined, close: () => undefined };
    },
  };
  const frames: DashboardDayState[] = [];
  function Probe() {
    frames.push(useDashboardDay(FIXTURE_DAY_WIRE.day));
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(DashboardClientProvider, { client, children: createElement(Probe) })));
    const { onDay, onState } = subscriptions[0];
    const day = status === "ready" ? FIXTURE_DAY_WIRE : { ...FIXTURE_DAY_WIRE, monthCounts: [] };
    await act(async () => onDay(day, day.snapshotCursor, status));
    for (const state of ["reconnecting", "degraded", "live", "stopped"] as const) {
      await act(async () => onState({ state }));
      expect(frames.at(-1)).toMatchObject({ connection: { state }, day: { state: "loaded" }, monthCountsState: status });
    }
    await act(async () => onState({ state: "connecting" }));
    expect(frames.at(-1)?.day.state).toBe("loading");
    expect(frames.at(-1)?.monthCountsState).toBeUndefined();

    await act(async () => onDay(day, day.snapshotCursor, status));
    const error = new DashboardClientError({ kind: "http", status: 503, message: "Day unavailable" });
    await act(async () => onState({ state: "stopped", error }));
    expect(frames.at(-1)?.day.state).toBe("failed");
    expect(frames.at(-1)?.monthCountsState).toBeUndefined();
  } finally {
    await act(async () => root.unmount());
  }
});

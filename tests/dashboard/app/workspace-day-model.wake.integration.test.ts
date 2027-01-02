// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it, vi } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import type { DashboardClient } from "../../../src/dashboard/client/index.js";
import { serverLocalDay } from "../../../src/dashboard/surfaces/shell/date-navigation-model.js";
import { IsoInstantSchema } from "../../../src/rules/identity/ids.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { publication, row } from "../../support/helpers/dashboard/inbox-wiring-harness.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();

afterEach(async () => {
  await screen.dispose();
  vi.restoreAllMocks();
  await world.cleanup();
}, 60_000);

type DaySubscription = { input: Parameters<DashboardClient["subscribeDay"]>[0]; state: string };

function publish({ input }: DaySubscription, title: string, source: number) {
  const { publications } = input;
  assert.ok(publications);
  return act(async () => publications.onPublication(publication(row("storage-degraded", { title }), source)));
}

const alerts = (title: string) => [...document.querySelectorAll('[data-ds-toast-viewport] [data-slot="toast"]:not([data-ending-style])')]
  .filter(toast => toast.textContent?.includes(title)).length;
const refusesDate = () => document.body.textContent?.includes("Choose a valid date") === true;

it("hands the inbox to a future link's day once the wake confirms that day", async () => {
  const relay = await world.open(undefined, "2026-12-22T18:30:00.000Z");
  assert.equal((await relay.client.readProfileSession()).state, "active");
  const { serverClock } = await relay.client.bootstrap();
  const yesterday = { ...serverClock, now: IsoInstantSchema.parse(new Date(Date.parse(serverClock.now) - 86_400_000).toISOString()) };
  const oldDay = serverLocalDay(yesterday), linkedDay = serverLocalDay(serverClock);
  assert.ok(oldDay < linkedDay);
  const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const show = (state: DocumentVisibilityState) => act(async () => {
    visible.mockReturnValue(state);
    document.dispatchEvent(new Event("visibilitychange"));
  });
  const wake = Promise.withResolvers<void>();
  const subscriptions: DaySubscription[] = [];
  const streams = () => subscriptions.map(({ input, state }) => [input.day, state]);
  let slept = false, wakeReads = 0;
  const client: DashboardClient = {
    ...relay.client,
    async bootstrap(signal) {
      if (!slept) return { ...await relay.client.bootstrap(signal), serverClock: yesterday };
      wakeReads += 1;
      await wake.promise;
      return relay.client.bootstrap(signal);
    },
    subscribeDay(input) {
      const subscription: DaySubscription = { input, state: "opening" };
      subscriptions.push(subscription);
      return relay.client.subscribeDay({ ...input, onState(state) {
        subscription.state = state.state;
        input.onState(state);
      } });
    },
  };
  window.history.replaceState(null, "", `/?day=${linkedDay}`);
  await screen.mountSurface(client, createElement(DashboardApp));
  await relay.waitFor(() => refusesDate() && subscriptions[0]?.state === "live" || undefined, "the refused future date with a live inbox");
  assert.deepEqual(streams(), [[oldDay, "live"]]);
  await publish(subscriptions[0], "Before the wake", 1);
  assert.equal(alerts("Before the wake"), 1);

  await show("hidden");
  slept = true;
  const wall = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => wall() + 86_400_000);
  assert.equal(wakeReads, 0);
  try {
    await show("visible");
    await relay.waitFor(() => wakeReads > 0 || undefined, "the held date check");
    assert.deepEqual(streams(), [[oldDay, "live"]]);
    assert.equal(refusesDate(), true);
  } finally { wake.resolve(); }

  await relay.waitFor(() => subscriptions[1]?.state === "live" || undefined, "the linked day's stream");
  assert.deepEqual(streams(), [[oldDay, "stopped"], [linkedDay, "live"]]);
  assert.equal(refusesDate(), false);
  assert.equal(new URLSearchParams(window.location.search).get("day"), linkedDay);
  await publish(subscriptions[0], "Late from the old day", 2);
  await publish(subscriptions[1], "First on the linked day", 3);
  assert.equal(alerts("Late from the old day"), 0);
  assert.equal(alerts("First on the linked day"), 1);
  assert.equal(wakeReads, 1);
  assert.deepEqual(streams(), [[oldDay, "stopped"], [linkedDay, "live"]]);
  assert.deepEqual(relay.stored.runs(), []);
  assert.equal(relay.stored.writeIntents(), 0);
  assert.deepEqual(relay.stored.writeAttempts(), []);
}, 180_000);

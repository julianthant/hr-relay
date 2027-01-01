// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, StrictMode } from "react";
import { afterEach, it } from "vitest";
import { DashboardApp } from "../../../src/dashboard/app/dashboard-app.js";
import { createDashboardClient } from "../../../src/dashboard/client/index.js";
import { serverLocalDay } from "../../../src/dashboard/surfaces/shell/date-navigation-model.js";
import { createDashboardAppMount } from "../../support/helpers/dashboard/dashboard-app-mount.js";
import { createRunJourneyWorld } from "../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();

afterEach(async () => {
  await screen.dispose();
  await world.cleanup();
  window.history.replaceState(null, "", "/");
}, 60_000);

function holdAfterDaySnapshot(response: Response, observed: () => void): Response {
  assert.ok(response.body);
  const decoder = new TextDecoder();
  let rest = "", held = false;
  return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, output) {
      if (held) return;
      output.enqueue(chunk);
      const frames = (rest + decoder.decode(chunk, { stream: true })).split("\n\n");
      rest = frames.pop() ?? "";
      held = frames.some(frame => frame.includes('"type":"snapshot"') && frame.includes('"topic":"dashboard-day"'));
      if (held) observed();
    },
  })), response);
}

function watchedStartup(origin: string, day: string) {
  const release = Promise.withResolvers<void>();
  const streams: AbortSignal[] = [];
  let bootstrapReplies = 0, firstSnapshot = false;
  const client = createDashboardClient({
    baseUrl: origin,
    prestartDay: () => day,
    async fetchImpl(url, init) {
      const { pathname, searchParams } = new URL(url);
      const headers = new Headers(init?.headers);
      headers.set("origin", origin);
      const matchingDay = pathname === "/events/v1" && searchParams.get("topics") === `dashboard-day:${day}`;
      const predicted = matchingDay && streams.length === 0;
      if (matchingDay) {
        assert.ok(init?.signal);
        streams.push(init.signal);
      }
      const response = await fetch(url, { ...init, headers });
      if (predicted) return holdAfterDaySnapshot(response, () => { firstSnapshot = true; });
      if (pathname === "/api/v1/bootstrap" && response.ok) {
        bootstrapReplies += 1;
        await release.promise;
      }
      return response;
    },
  });
  return { client, streams, release, bootstrapReplies: () => bootstrapReplies, firstSnapshot: () => firstSnapshot };
}

const emptyQueue = () => document.querySelector("[data-queue-scroll]")?.textContent?.includes("No runs on this day") || undefined;

async function currentStartup(invalid: boolean) {
  const relay = await world.open(undefined, "2026-08-03T17:30:00.000Z");
  assert.equal((await relay.client.readProfileSession()).state, "active");
  const day = serverLocalDay((await relay.client.bootstrap()).serverClock);
  const watched = watchedStartup(relay.origin, day);
  window.history.replaceState(null, "", `/?day=${day}${invalid ? "&view=invalid" : ""}`);
  try {
    await screen.mountSurface(watched.client, createElement(StrictMode, null, createElement(DashboardApp)));
    const predicted = await relay.waitFor(() => watched.bootstrapReplies() === 1 ? watched.streams[0] : undefined,
      "the predicted day stream while the successful Bootstrap reply is held");
    await relay.waitFor(() => watched.firstSnapshot() || undefined, "the predicted stream's day snapshot before Bootstrap release");
    assert.equal(watched.streams.length, 1);
    assert.equal(predicted.aborted, false);
    await act(async () => { watched.release.resolve(); });
    return { relay, watched, predicted };
  } finally {
    watched.release.resolve();
  }
}

it("releases a successful startup day prediction on an invalid link and opens a fresh Queue stream", async () => {
  const { relay, watched, predicted } = await currentStartup(true);
  await relay.waitFor(() => predicted.aborted || undefined, "the unused stream to close");
  assert.match(document.body.textContent ?? "", /Invalid navigation link/u);
  assert.ok(document.querySelector("[data-queue-scroll]") === null);
  assert.equal(watched.streams.length, 1);
  await relay.press(() => document.body, /^Open dashboard$/u);
  await relay.waitFor(emptyQueue, "the Queue from the replacement day stream");
  assert.equal(watched.bootstrapReplies(), 1);
  assert.equal(watched.streams.length, 2);
  assert.equal(watched.streams[1]?.aborted, false);
  assert.deepEqual(relay.stored.runs(), []);
  assert.equal(relay.stored.writeIntents(), 0);
  await screen.dispose();
  assert.ok(watched.streams.every(signal => signal.aborted));
}, 180_000);

it("keeps the claimed startup stream while its Queue owns it", async () => {
  const { relay, watched, predicted } = await currentStartup(false);
  await relay.waitFor(emptyQueue, "the Queue from the predicted day stream");
  assert.equal(watched.bootstrapReplies(), 1);
  assert.equal(watched.streams.length, 1);
  assert.ok(watched.streams[0] === predicted);
  assert.equal(predicted.aborted, false);
  assert.deepEqual(relay.stored.runs(), []);
  assert.equal(relay.stored.writeIntents(), 0);
  await screen.dispose();
  assert.equal(predicted.aborted, true);
}, 180_000);

// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement } from "react";
import { afterEach, it } from "vitest";
import { createDashboardClient } from "../../../../../src/dashboard/client/index.js";
import { TooltipProvider } from "../../../../../src/dashboard/ds/ui.js";
import { createServedClock, ServedClockContext } from "../../../../../src/dashboard/state/served-clock.js";
import { shiftDay } from "../../../../../src/dashboard/surfaces/shared/date-range-choice-model.js";
import { DailyRecords } from "../../../../../src/dashboard/surfaces/spreadsheets/design/daily-records.js";
import { searchPartitionDay } from "../../../../../src/models/dashboard/search-calendar.js";
import { createDashboardAppMount } from "../../../../support/helpers/dashboard/dashboard-app-mount.js";
import { chooseRecordDates } from "../../../../support/helpers/dashboard/records-dates.js";
import { createRunJourneyWorld } from "../../../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(world.cleanup, 60_000);

it("opens Records two days ahead and reads only the server day again on Today", async () => {
  const capturedAt = "2026-07-06T20:00:00.000Z";
  const relay = await world.open(undefined, capturedAt);
  const reads: (string | null)[] = [];
  const grouped: string[] = [];
  const client = createDashboardClient({ baseUrl: relay.origin, fetchImpl: (url, init) => {
    const request = new URL(url);
    if (request.pathname === "/api/v1/records/daily") reads.push(request.searchParams.get("from"));
    if (request.pathname === "/api/v1/records/daily/search" && typeof init?.body === "string") grouped.push(init.body);
    const headers = new Headers(init?.headers);
    headers.set("origin", relay.origin);
    return fetch(url, { ...init, headers });
  } });
  await client.readProfileSession();
  const { serverClock } = await client.bootstrap();
  assert.equal(serverClock.now, capturedAt);
  const today = searchPartitionDay(new Date(serverClock.now));
  const ahead = shiftDay(today, 2);
  const clock = createServedClock(`${ahead}T20:00:00Z`);
  const empty = () => document.body.textContent?.includes("No records yet") || undefined;
  try {
    await screen.mountSurface(client, createElement(ServedClockContext.Provider, { value: clock },
      createElement(TooltipProvider, null, createElement(DailyRecords))));
    await relay.waitFor(empty, "the empty server day");
    assert.deepEqual(reads, [ahead, today]);
    await chooseRecordDates(document.body, "Today");
    await relay.waitFor(() => reads.length === 3 && empty() || undefined, "Today to finish");
    assert.deepEqual(reads, [ahead, today, today]);
    assert.ok(document.querySelector('button[aria-label="Today Dates"]'));
    await relay.press(() => document.body, /^All results Result$/u);
    for (const label of ["Pending", "Failed"]) {
      const item = await relay.waitFor(() => document.querySelector<HTMLElement>(`[role="menuitemcheckbox"][aria-label="${label}"]`), label);
      await act(async () => item.click());
    }
    await relay.waitFor(() => grouped.at(-1)?.includes("failed") && empty() || undefined, "the grouped selection on the corrected server day");
    assert.deepEqual(JSON.parse(grouped.at(-1) ?? "{}"), { month: today.slice(0, 7), from: today, to: today, outcomes: ["failed", "pending"] });
    assert.ok(document.querySelector('button[aria-label="2 results Result"]'));
    assert.deepEqual(relay.stored.runs(), []);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    await screen.dispose();
  }
}, 180_000);

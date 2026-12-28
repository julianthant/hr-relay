// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import { afterEach, it } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { TooltipProvider } from "../../../../src/dashboard/ds/ui.js";
import { ActivityReport } from "../../../../src/dashboard/surfaces/activity/activity.js";
import { createDashboardAppMount } from "../../../support/helpers/dashboard/dashboard-app-mount.js";
import { chooseRecordDates } from "../../../support/helpers/dashboard/records-dates.js";
import { createRunJourneyWorld } from "../../../support/helpers/dashboard/run-journey-world.js";

const world = createRunJourneyWorld();
const screen = createDashboardAppMount();
afterEach(world.cleanup, 60_000);

function section(name: string) {
  const node = document.querySelector<HTMLElement>(`section[aria-label="${name}"]`);
  assert.ok(node, name);
  return node;
}

async function choose(name: string, days: number) {
  const radio = section(name).querySelector<HTMLInputElement>(`input[value="Last ${days} days"]`);
  assert.ok(radio);
  await act(async () => {
    radio.focus();
    radio.click();
  });
  assert.ok(radio.checked && radio.matches(":focus"));
}

it("shares one pending week across sections and reads only distinct Pacific periods across DST", async () => {
  const relay = await world.open(undefined, "2026-03-10T06:59:00.000Z");
  const reads: string[] = [];
  const release = Promise.withResolvers<void>();
  let first: AbortSignal | null | undefined;
  const client = createDashboardClient({ baseUrl: relay.origin, fetchImpl: async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.startsWith("/api/v1/reports/activity")) {
      reads.push([pathname.split("/").at(-1), searchParams.get("from"), searchParams.get("to")].join(" "));
      if (reads.length === 1) {
        first = init?.signal;
        await release.promise;
      }
    }
    const headers = new Headers(init?.headers);
    headers.set("origin", relay.origin);
    return fetch(url, { ...init, headers });
  } });
  await client.readProfileSession();
  await client.bootstrap();
  function Page() {
    const [range, onRange] = useState("");
    return createElement(ActivityReport, { client, today: "2026-03-09", range, onRange });
  }
  try {
    await screen.mountSurface(client, createElement(TooltipProvider, null, createElement(Page)));
    await relay.waitFor(() => reads.length || undefined, "shared week");
    await choose("Runs", 30);
    await relay.waitFor(() => section("Runs").textContent?.includes("No runs in this period") || undefined, "month");
    assert.equal(first?.aborted, false);
    release.resolve();
    await relay.waitFor(() => section("Assistant").textContent?.includes("No assistant use") || undefined, "week");
    assert.match(section("Workflows").textContent ?? "", /No finished runs/);
    await choose("Workflows", 30);
    await choose("Assistant", 30);
    assert.deepEqual(reads, ["population 2026-03-03 2026-03-09", "population 2026-02-08 2026-03-09"]);
    await chooseRecordDates(section("Assistant"), "Last 90 days");
    await relay.waitFor(() => reads.length === 3 && !section("Assistant").querySelector("[aria-busy=true]") || undefined, "usage");
    assert.equal(reads[2], "activity 2025-12-10 2026-03-09");
    assert.equal(section("Assistant").querySelector("input:checked") === null, true);
    assert.equal(section("Runs").querySelector<HTMLInputElement>("input:checked")?.value, "Last 30 days");
    assert.deepEqual(relay.stored.runs(), []);
    assert.equal(relay.stored.writeIntents(), 0);
  } finally {
    release.resolve();
    await screen.dispose();
  }
}, 180_000);

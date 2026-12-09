import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, it } from "vitest";
import { createDashboardReadHost } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { LANE_LOAD_ORDER_ENTRY, LANE_LOAD_ORDER_SUFFIX } from "../../../support/fixtures/backend/dashboard-lane-load-order.js";
import { LANE_READS_ENTRY, laneSleep } from "../../../support/fixtures/backend/dashboard-lane-reads.js";
import { openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function navigationLane(name: string, entry: URL) {
  const fixture = await openBoundDatabaseFixture(name);
  cleanups.push(() => fixture.close());
  const lanes = createDashboardReadHost({ admission: fixture.profile.admission, database: fixture.database, clock: systemClock, entry });
  cleanups.push(() => lanes.close());
  await lanes.ready;
  return { fixture, lanes };
}

it("names the lane and the work that outlived its graceful shutdown deadline", async () => {
  const { lanes } = await navigationLane("read-lane-close-named", LANE_READS_ENTRY);
  const outcome = lanes.read(laneSleep, { tag: "outlives", ms: 4_000 }).then(() => "answered", () => "refused");
  await delay(500);
  const forced: string[] = [];
  await lanes.close(error => { forced.push(error.message); });
  assert.equal(await outcome, "refused");
  assert.deepEqual(forced, ["dashboard read lane exceeded its graceful shutdown deadline: navigation (asked to close while read lane-sleep; at the deadline read lane-sleep)"]);
});

it("turns its event loop between loading the task registry and the activity module, so a close is not held behind both", async () => {
  const { fixture } = await navigationLane("read-lane-load-order", LANE_LOAD_ORDER_ENTRY);
  const log = fixture.path + LANE_LOAD_ORDER_SUFFIX;
  cleanups.push(() => { rmSync(log, { force: true }); });
  const loads = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(line => line.split(" ")) : [];
  for (let attempt = 0; attempt < 600 && loads().length < 2; attempt++) await delay(25);
  const [first, second] = loads();
  assert.deepEqual([first?.[0], second?.[0]], ["task-registry", "activity"]);
  assert.ok(Number(second?.[1]) > Number(first?.[1]), "the registry and the activity module loaded in one event-loop turn");
}, 60_000);

it("TEMPORARY probe of close latency through warm-up", async () => {
  const fixture = await openBoundDatabaseFixture("read-lane-close-probe");
  cleanups.push(() => fixture.close());
  const rows: string[] = [];
  for (let waitMs = 0; waitMs <= 3_000; waitMs += 100) {
    const lanes = createDashboardReadHost({ admission: fixture.profile.admission, database: fixture.database, clock: systemClock,
      entry: new URL("../../../../src/backend/app/composition/dashboard/read-lane-entry.js", import.meta.url) });
    cleanups.push(() => lanes.close());
    await lanes.ready;
    await delay(waitMs);
    const forced: string[] = [];
    const started = systemClock.monotonicMs();
    await lanes.close(error => { forced.push(error.message); });
    rows.push(`${String(waitMs)}=${String(Math.round(systemClock.monotonicMs() - started))}${forced.join()}`);
  }
  assert.fail(`PROBE ${rows.join(" ")}`);
}, 180_000);

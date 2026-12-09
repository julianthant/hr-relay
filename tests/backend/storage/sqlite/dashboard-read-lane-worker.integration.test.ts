import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, describe, it } from "vitest";
import { createDashboardReadHost, type DashboardReadLanes } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { LANE_EVALUATING_SUFFIX, LANE_EVALUATION_STALL_SUFFIX, LANE_LAZY_ENTRY, LANE_WARM_STALL_SUFFIX, LANE_WARM_STALLED_SUFFIX, laneLazySearchStatus, laneLazyStatus } from "../../../support/fixtures/backend/dashboard-lane-lazy-entry.js";
import { laneLazyPrebuilt } from "../../../support/fixtures/backend/dashboard-lane-lazy-read.js";
import { openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function idleUntilPrebuilt(lanes: DashboardReadLanes): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    const status = JSON.parse((await lanes.read(laneLazyStatus, {})).body) as { prebuilt: boolean };
    if (status.prebuilt) return;
    await delay(25);
  }
  assert.fail("the idle lane never prebuilt its lazily loaded read");
}

describe("a lane whose read module loads lazily", () => {
  it("loads the module and runs its prebuild while idle, before that read is first asked for", async () => {
    const fixture = await openBoundDatabaseFixture("read-lane-lazy-prebuild");
    cleanups.push(() => fixture.close());
    const lanes = createDashboardReadHost({ admission: fixture.profile.admission, database: fixture.database, clock: systemClock,
      lanes: ["navigation"], entry: LANE_LAZY_ENTRY });
    cleanups.push(() => lanes.close());
    await lanes.ready;
    await idleUntilPrebuilt(lanes);
    const askedAt = systemClock.nowMs();
    const reply = JSON.parse((await lanes.read(laneLazyPrebuilt, {})).body) as { prebuiltAt: number | null };
    assert.ok(reply.prebuiltAt !== null && reply.prebuiltAt <= askedAt, "the first read found its resources already built");
  });

  it("leaves a navigation module unloaded in the search lane, which never serves it", async () => {
    const fixture = await openBoundDatabaseFixture("read-lane-lazy-own-lane");
    cleanups.push(() => fixture.close());
    const lanes = createDashboardReadHost({ admission: fixture.profile.admission, database: fixture.database, clock: systemClock,
      lanes: ["navigation", "search"], entry: LANE_LAZY_ENTRY });
    cleanups.push(() => lanes.close());
    await lanes.ready;
    await idleUntilPrebuilt(lanes);
    for (let attempt = 0; attempt < 10; attempt++) {
      const status = JSON.parse((await lanes.read(laneLazySearchStatus, {})).body) as { loaded: boolean };
      assert.equal(status.loaded, false, "the search lane loaded a module declared for the navigation lane");
      await delay(25);
    }
  });

  it("stops inside the graceful shutdown deadline when shutdown starts while a warm-up module is still loading", async () => {
    const fixture = await openBoundDatabaseFixture("read-lane-warm-shutdown");
    cleanups.push(() => fixture.close());
    writeFileSync(fixture.path + LANE_WARM_STALL_SUFFIX, "");
    cleanups.push(() => { for (const suffix of [LANE_WARM_STALL_SUFFIX, LANE_WARM_STALLED_SUFFIX]) rmSync(fixture.path + suffix, { force: true }); });
    const lanes = createDashboardReadHost({ admission: fixture.profile.admission, database: fixture.database, clock: systemClock,
      lanes: ["navigation"], entry: LANE_LAZY_ENTRY });
    const forced: Error[] = [];
    cleanups.push(() => lanes.close());
    await lanes.ready;
    for (let attempt = 0; attempt < 200 && !existsSync(fixture.path + LANE_WARM_STALLED_SUFFIX); attempt++) await delay(25);
    assert.ok(existsSync(fixture.path + LANE_WARM_STALLED_SUFFIX), "the idle lane never started loading its warm-up module");
    await lanes.close(error => { forced.push(error); });
    assert.deepEqual(forced.map(error => error.message), [], "the lane was terminated instead of stopping on its own");
  });

  it("ends inside the graceful shutdown deadline when shutdown starts while a module importing a top-level await is still evaluating", async () => {
    const fixture = await openBoundDatabaseFixture("read-lane-evaluation-shutdown");
    cleanups.push(() => fixture.close());
    writeFileSync(fixture.path + LANE_EVALUATION_STALL_SUFFIX, "");
    cleanups.push(() => { for (const suffix of [LANE_EVALUATION_STALL_SUFFIX, LANE_EVALUATING_SUFFIX]) rmSync(fixture.path + suffix, { force: true }); });
    const lanes = createDashboardReadHost({ admission: fixture.profile.admission, database: fixture.database, clock: systemClock,
      lanes: ["navigation"], entry: LANE_LAZY_ENTRY });
    const forced: Error[] = [];
    cleanups.push(() => lanes.close());
    await lanes.ready;
    for (let attempt = 0; attempt < 200 && !existsSync(fixture.path + LANE_EVALUATING_SUFFIX); attempt++) await delay(25);
    assert.ok(existsSync(fixture.path + LANE_EVALUATING_SUFFIX), "the idle lane never started evaluating its warm-up module");
    const closing = performance.now();
    await lanes.close(error => { forced.push(error); });
    assert.ok(performance.now() - closing < 2_000, "the lane outlived its graceful shutdown deadline while the module evaluated");
    assert.deepEqual(forced.map(error => error.message), [], "the lane missed its graceful shutdown deadline while the module evaluated");
  });
});

import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, it } from "vitest";
import { createComposedDashboardReadHost } from "../../../../src/backend/app/composition/dashboard/runtime-resources.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("probes how long a ready navigation lane takes to close at each point of its warm-up", async () => {
  const fixture = await openBoundDatabaseFixture("read-lane-close-probe");
  cleanups.push(() => fixture.close());
  const rows: string[] = [];
  for (let waitMs = 0; waitMs <= 4_000; waitMs += 100) {
    const lanes = createComposedDashboardReadHost({ admission: fixture.profile.admission, database: fixture.database, clock: systemClock });
    cleanups.push(() => lanes.close());
    await lanes.ready;
    await delay(waitMs);
    const forced: string[] = [];
    const started = systemClock.monotonicMs();
    await lanes.close(error => { forced.push(error.message); });
    rows.push(`${String(waitMs)}=${String(Math.round(systemClock.monotonicMs() - started))}ms ${forced.join()}`);
  }
  assert.fail(`PROBE ${rows.join(" | ")}`);
}, 180_000);

import assert from "node:assert/strict";
import { availableParallelism } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { it } from "vitest";
import { createDashboardReadHost } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";

it("TEMPORARY reproduction of grace expiry under CPU load", async () => {
  const fixture = await openBoundDatabaseFixture("read-lane-expiry-probe");
  const entries = { before: "../../../support/fixtures/backend/dashboard-lane-prefix-entry.js",
    after: "../../../../src/backend/app/composition/dashboard/read-lane-entry.js" };
  const rows: string[] = [];
  for (const load of [availableParallelism(), availableParallelism() * 2]) {
    const busy = Array.from({ length: load }, () => new Worker("for(;;){}", { eval: true }));
    for (const [label, entry] of Object.entries(entries)) {
      for (const waitMs of [100, 600, 1_500]) {
        const lanes = createDashboardReadHost({ admission: fixture.profile.admission, database: fixture.database, clock: systemClock,
          entry: new URL(entry, import.meta.url) });
        await lanes.ready;
        await delay(waitMs);
        const forced: string[] = [];
        const started = systemClock.monotonicMs();
        await lanes.close(error => { forced.push(error.message.replace(/^.*navigation /u, "")); });
        rows.push(`${label} busy${String(load)} at${String(waitMs)}=${String(Math.round(systemClock.monotonicMs() - started))}ms${forced.join()}`);
      }
    }
    await Promise.all(busy.map(worker => worker.terminate()));
  }
  fixture.close();
  assert.fail(`PROBE ${rows.join("; ")}`);
}, 180_000);

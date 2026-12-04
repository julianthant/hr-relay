import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, it } from "vitest";
import { createDashboardReadHost, ReadLaneClosedError } from "../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { LANE_READS_ENTRY, laneSearch } from "../../../support/fixtures/backend/dashboard-lane-reads.js";
import { openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function startHost(refuseReplacement = false) {
  const fixture = await openBoundDatabaseFixture("read-lane-ready-retry");
  cleanups.push(() => fixture.close());
  const entry = join(fixture.profile.workspace, "read-lane.mjs");
  const attempted = join(fixture.profile.workspace, "navigation-attempted");
  writeFileSync(entry, `
import { existsSync, writeFileSync } from "node:fs";
import { workerData } from "node:worker_threads";
if (workerData.start.lane === "navigation") {
  if (!existsSync(${JSON.stringify(attempted)})) {
    writeFileSync(${JSON.stringify(attempted)}, "");
    process.exit(72);
  }
  if (${refuseReplacement}) throw new Error("fixture-navigation-start-refused");
}
await import(${JSON.stringify(LANE_READS_ENTRY.href)});
`);
  const lanes = createDashboardReadHost({ admission: fixture.profile.admission, database: fixture.database, clock: systemClock,
    entry: pathToFileURL(entry), lanes: ["navigation", "search"] });
  cleanups.push(() => lanes.close());
  return lanes;
}

it("resolves initial readiness after navigation restarts and the deferred search lane opens", async () => {
  const lanes = await startHost();
  const ready = Promise.allSettled([lanes.ready]);
  const reply = await lanes.read(laneSearch, { tag: "after-retry", ms: 0 });
  assert.deepEqual(JSON.parse(reply.body), { tag: "after-retry", run: 1 });
  assert.equal(lanes.status().restarts, 1);
  assert.deepEqual(await ready, [{ status: "fulfilled", value: undefined }]);
});

it("rejects initial readiness with the permanent refusal after navigation exhausts its retries", async () => {
  const lanes = await startHost(true);
  await assert.rejects(lanes.ready, /fixture-navigation-start-refused/u);
  assert.equal(lanes.status().restarts, 3);
  await assert.rejects(lanes.read(laneSearch, { tag: "unavailable", ms: 0 }), /fixture-navigation-start-refused/u);
});

it("rejects pending initial readiness when the host closes", async () => {
  const lanes = await startHost();
  await Promise.all([assert.rejects(lanes.ready, ReadLaneClosedError), lanes.close()]);
});

import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, it, vi } from "vitest";
import { createDashboardReadHost } from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { openBoundDatabaseFixture } from "../../../../support/helpers/admission-fixture.js";
import { scaledMs } from "../../../../support/time-scale.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const ENTRY = new URL("../../../../../src/backend/app/composition/dashboard/read-lane-entry.ts", import.meta.url);

it.each([
  "runs/queries/bootstrap",
  "app/composition/dashboard/activity",
  "app/composition/dashboard/notification-sources",
  "app/composition/dashboard/notification-wiring",
  "app/composition/dashboard/queue",
  "app/composition/dashboard/run-detail",
  "app/composition/dashboard/settings",
  "runs/queries/calendar",
  "app/composition/dashboard/assistant-failure-patterns",
  "app/composition/dashboard/shell",
])("closes a lane that is still evaluating %s without aborting the process", async module => {
  const fixture = await openBoundDatabaseFixture("read-lane-close-mid-import");
  cleanups.push(() => fixture.close());
  const entry = join(fixture.profile.workspace, "read-lane.mjs");
  const evaluating = join(fixture.profile.workspace, "evaluating");
  const stall = `\n;process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(evaluating)}, ""); for (;;);`;
  writeFileSync(entry, `
import { registerHooks } from "node:module";
registerHooks({ load(url, context, nextLoad) {
  const loaded = nextLoad(url, context);
  if (!new URL(url).pathname.endsWith(${JSON.stringify(`/src/backend/${module}.ts`)})) return loaded;
  return { ...loaded, source: String(loaded.source) + ${JSON.stringify(stall)} };
} });
await import(${JSON.stringify(ENTRY.href)});
`);
  const lanes = createDashboardReadHost({ admission: fixture.profile.admission, database: fixture.database, clock: systemClock,
    entry: pathToFileURL(entry), lanes: ["navigation", "search"] });
  cleanups.push(() => lanes.close());
  await vi.waitFor(() => { assert.ok(existsSync(evaluating)); }, { timeout: scaledMs(20_000) });
  const forced: string[] = [];

  await lanes.close(error => { forced.push(error.message); });

  assert.match(forced.join("\n"), /exceeded its graceful shutdown deadline/u);
});

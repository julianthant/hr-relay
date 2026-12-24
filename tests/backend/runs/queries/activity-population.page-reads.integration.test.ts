import { expect, it, vi } from "vitest";
import { createActivityPopulationService } from "../../../../src/backend/runs/queries/activity-population.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { ActivityPopulationRunSchema } from "../../../../src/models/dashboard/activity.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { openBoundDatabaseFixture } from "../../../support/helpers/admission-fixture.js";
import { runRecordOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";

const RANGE = { from: "2026-10-01", to: "2026-10-01" };
const AT = "2026-10-01T12:00:00.000Z";

function recordTitleReads() {
  const titlesRead = new Set<string>();
  const parseRun = ActivityPopulationRunSchema.parse.bind(ActivityPopulationRunSchema);
  const parse = vi.spyOn(ActivityPopulationRunSchema, "parse").mockImplementation(input => {
    const row = parseRun(input);
    const { runId, title } = row;
    return Object.defineProperty(row, "title", {
      enumerable: true,
      get() {
        titlesRead.add(runId);
        return title;
      },
    });
  });
  return { titlesRead, restore: () => parse.mockRestore() };
}

it("reads only the requested page without normalizing blank searches", async () => {
  const clock = manualClock(new Date(AT));
  const fixture = await openBoundDatabaseFixture("activity-population-page-reads", clock);
  const { database } = fixture;
  const { titlesRead, restore } = recordTitleReads();
  try {
    database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    for (let seed = 1; seed <= 42; seed++) {
      database.authority.runs.enqueue(runRecordOf({ seed, enqueuedAt: AT, dryRun: true, displayName: `Person ${seed}` }));
    }
    const service = createActivityPopulationService({ database, clock, ledger: createTransactionHistory(database.authority),
      descriptors: { resolve: id => id === personLookupDescriptor.id ? personLookupDescriptor : undefined } });
    const { population, snapshot } = service.read(RANGE);
    const runIds = population.map(row => row.runId);
    const [run] = runIds;
    const pageIds = runIds.slice(20, 40);
    titlesRead.clear();

    const page = service.readSelected(RANGE, snapshot.token, { metric: "outstanding", query: "  ", page: 1, run }).browse;
    expect(titlesRead).toEqual(new Set([run, ...pageIds]));
    expect(page).toMatchObject({ total: 42, totalMatches: 42, start: 20, run: { runId: run } });
    expect(page?.rows.map(row => row.runId)).toEqual(pageIds);

    const sort = { column: "duration", direction: "descending" };
    const sorted = service.readSelected(RANGE, snapshot.token, { metric: "outstanding", page: 0, sort }).browse;
    expect(sorted?.rows.map(row => row.runId)).toEqual(Array.from({ length: 20 }, (_, index) => uuidOf(index + 1)));
  } finally {
    restore();
    await fixture.close();
  }
});

import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { createAuthorityAccountingTestWorld } from "../../../support/helpers/backend/authority-accounting-world.js";
import { UUID_8 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, RUN_ID, WORKFLOW_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";

const { cleanup, openDatabase, prepareRunning } = createAuthorityAccountingTestWorld();

afterEach(cleanup);

const RANGE = ["2026-07-30", "2026-08-01"] as const;

describe("queue day reads", () => {
  it("counts top-level runs per local day and lists the day's attempts for the selected items", async () => {
    const database = await openDatabase();
    assert.deepEqual([...database.dashboard.readQueueDayCounts(...RANGE)], []);
    const run = prepareRunning(database);
    const counts = [...database.dashboard.readQueueDayCounts(...RANGE)];
    assert.equal(counts.length, 1);
    const [day, count] = counts[0] ?? [];
    assert.ok(day);
    assert.equal(count, 1);
    assert.deepEqual([...database.dashboard.readQueueDayCounts(day, day)], counts);
    assert.deepEqual([...database.dashboard.readQueueDayCounts("2026-01-01", "2026-01-02")], []);

    const item = { workflowId: WORKFLOW_ID, itemId: QUEUED_RUN.envelope.itemId };
    assert.deepEqual(database.dashboard.listQueueItemAttempts(day, [item]), [run]);
    assert.deepEqual(database.dashboard.listQueueItemAttempts(day, [{ ...item, itemId: UUID_8 }]), []);
    assert.deepEqual(database.dashboard.listQueueItemAttempts("2026-01-01", [item]), []);
    assert.deepEqual(database.dashboard.listQueueItemAttempts(day, []), []);
    assert.equal(run.envelope.runId, RUN_ID);
  });

  it("refuses a reversed range and malformed days or items", async () => {
    const database = await openDatabase();
    assert.throws(() => database.dashboard.readQueueDayCounts(RANGE[1], RANGE[0]), /queue-day-count-range-invalid/u);
    assert.throws(() => database.dashboard.readQueueDayCounts("yesterday", RANGE[1]));
    assert.throws(() => database.dashboard.listQueueItemAttempts("yesterday", []));
    assert.throws(() => database.dashboard.listQueueItemAttempts(RANGE[0], [{ workflowId: WORKFLOW_ID }]));
  });
});

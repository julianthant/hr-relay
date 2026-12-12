import assert from "node:assert/strict";
import { it } from "vitest";
import { queryQueueSummaries } from "../../../../src/backend/runs/queries/queue-summaries.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { foundationFixture } from "../../../support/helpers/database-foundation/fixtures.js";

it("pages same-day runs from different workflows in SQLite cursor order", async () => {
  const { db, run, dispose } = await foundationFixture();
  try {
    const firstId = "B0000000-0000-4000-8000-000000000001";
    const secondId = "a0000000-0000-4000-8000-000000000002";
    for (const [workflow, runId] of [["person-lookup", secondId], ["other-workflow", firstId]] as const) {
      db.authority.runs.enqueue(RunRecordSchema.parse({
        ...run,
        envelope: { ...run.envelope, workflow, runId, itemId: runId },
        lifecycle: { state: "queued" },
        version: 1,
        claimGeneration: 0,
      }));
    }
    const query = { status: "queued", limit: 1 } as const;
    const first = queryQueueSummaries(db, query);
    assert.deepEqual(first.items.map(row => row.runId), [firstId]);
    assert.ok(first.next);
    const second = queryQueueSummaries(db, { ...query, after: first.next });
    assert.deepEqual(second.items.map(row => row.runId), [secondId]);
    assert.equal(second.next, null);
  } finally {
    await dispose();
  }
});

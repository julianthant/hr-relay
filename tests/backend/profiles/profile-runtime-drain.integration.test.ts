import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { it, vi } from "vitest";
import { composeProfileActivity } from "../../../src/backend/profiles/profile-runtime.js";
import { RunRecordService } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { runRecordOf } from "../../support/helpers/backend/dashboard-run-seeds.js";
import { openAuthorityHarness } from "../../support/helpers/phase1f-executor-harness.js";

function commandScans(path: string, executed: readonly string[]): number {
  using raw = new DatabaseSync(path, { readOnly: true });
  const scanned = new Map([...new Set(executed)].filter(sql => /\bFROM commands\b/u.test(sql)).map(sql => {
    const plan = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all();
    return [sql, plan.some(row => typeof row.detail === "string" && /^SCAN (?!CONSTANT ROW)/u.test(row.detail))];
  }));
  return executed.filter(sql => scanned.get(sql) === true).length;
}

async function readsDuringStop(waiting: number) {
  const fixture = await openAuthorityHarness();
  const { database, clock, profile } = fixture;
  try {
    const lifecycle = new RunRecordService({ database, clock, ids: { uuid: randomUUID },
      publishQueued: () => { throw new Error("unexpected enqueue"); } });
    database.withAuthorityTransaction(({ runs }) => {
      for (let seed = 1; seed <= waiting; seed++) runs.enqueue(runRecordOf({ seed, enqueuedAt: clock.now().toISOString() }));
    });
    const activity = composeProfileActivity({ database, clock, lifecycle, admission: profile.admission,
      supervisor: { snapshot: () => [], stopAll: async () => [] } });
    const reads = [vi.spyOn(StatementSync.prototype, "all"), vi.spyOn(StatementSync.prototype, "get"), vi.spyOn(StatementSync.prototype, "iterate")];
    try {
      activity.requestShutdown(profile.admission.profileBinding.profileId);
      await activity.awaitCancellation();
      const executed = reads.flatMap(read => read.mock.contexts).filter(statement => statement instanceof StatementSync)
        .map(statement => statement.sourceSQL);
      assert.equal(database.authority.runs.listByPauseState("paused").length, waiting);
      return {
        scans: commandScans(fixture.path, executed),
        bulkParents: executed.filter(sql => sql.includes("family = 'bulk-parent'")).length,
        admissions: executed.filter(sql => sql.includes("'$.operation')='application-admission'")).length,
      };
    } finally {
      for (const read of reads) read.mockRestore();
    }
  } finally { await fixture.dispose(); }
}

it("scans the command history as often for nine waiting runs at shutdown as for three", async () => {
  const few = await readsDuringStop(3);
  assert.ok(few.bulkParents > 0);
  assert.ok(few.admissions > 0);
  assert.deepEqual(await readsDuringStop(9), few);
});

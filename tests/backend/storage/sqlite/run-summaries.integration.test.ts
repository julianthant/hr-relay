import assert from "node:assert/strict";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { it, vi } from "vitest";
import { foundationFixture,id } from "../../../support/helpers/database-foundation/fixtures.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";

it("keeps a complete prior generation across rollback and independent-reader snapshots",async ()=>{
  const f=await foundationFixture();let peer:AuthorityDatabase|undefined;
  try{
    const before=f.db.dashboard.readRunSummaries();
    peer=AuthorityDatabase.open({path:f.path,busyTimeoutMs:50,migrationOwner:"q-reader"},{ clock: f.clock });
    peer.withAuthorityReadSnapshot(()=>{
      assert.deepEqual(peer?.dashboard.readRunSummaries(),before);
      f.createRun(id(4000));
      assert.deepEqual(peer?.dashboard.readRunSummaries(),before);
    });
    const current=f.db.dashboard.readRunSummaries();assert.equal(current.length,2);
    const generation=f.db.getMeta().authorityGeneration;
    assert.throws(()=>f.db.withAuthorityTransaction(()=>{f.createRun(id(4001));throw new Error("interrupted");}),/interrupted/);
    assert.deepEqual(f.db.dashboard.readRunSummaries(),current);
    assert.equal(f.db.getMeta().authorityGeneration,generation);
    f.db.withAuthorityTransaction(()=>{assert.throws(()=>peer?.authority.runs.updatePresentation({runId:f.run.envelope.runId,expectedVersion:f.run.version,displayName:"Must not commit",now:f.run.updatedAt}),/locked|busy/);});
    assert.deepEqual(f.db.dashboard.readRunSummaries(),current);
    assert.equal(f.db.getMeta().authorityGeneration,generation);
    peer.close();
    peer=AuthorityDatabase.open({path:f.path,busyTimeoutMs:50,migrationOwner:"q-restart"},{ clock: f.clock });
    assert.deepEqual(peer.dashboard.readRunSummaries(),current);
  }finally{peer?.close();await f.dispose();}
});

it("prepares queue and run-panel statements once on each authority connection", async () => {
  const f = await foundationFixture();
  const tagStores = vi.spyOn(DatabaseSync.prototype, "createTagStore");
  const pageQuery = /FROM runs INDEXED BY runs_workflow_day_idx WHERE workflow=\?/u;
  const readStatements = [
    pageQuery,
    /^SELECT envelope_json FROM runs WHERE id=\?$/u,
    /^SELECT \* FROM run_failures WHERE id = \?$/u,
    /^SELECT \* FROM settings_snapshots WHERE id = \?$/u,
  ];
  const missingId = id(4499);
  function checkConnection() {
    const reader = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 50, migrationOwner: "summary-statement-cache" }, { clock: f.clock });
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    let prepared: StatementSync | undefined;
    try {
      for (const day of ["2026-09-08", "2026-09-09"]) {
        const page = reader.dashboard.queryRunSummaries({ workflow: f.run.envelope.workflow, limit: 1 });
        assert.deepEqual(page.items.map(row => row.runId), [f.run.envelope.runId]);
        const calendar = reader.dashboard.queryRunCalendar({ month: "2026-09", day, today: "2026-09-09" });
        assert.equal(calendar.day, day);
        assert.deepEqual(reader.authority.runs.get(f.run.envelope.runId), f.run);
        assert.equal(reader.authority.lifecycleJournal.getCommand(missingId), undefined);
        assert.equal(reader.authority.commands.readForNotice(missingId), undefined);
        assert.equal(reader.authority.failures.get(missingId), undefined);
        assert.deepEqual(reader.authority.configSnapshots.get(f.snapshot.configSnapshotId), f.snapshot);
      }
      for (const pattern of readStatements) {
        const matches = prepare.mock.calls.filter(([sql]) => pattern.test(sql));
        assert.equal(matches.length, 1, String(pattern));
      }
      assert.ok(prepare.mock.calls.every(([sql]) => sql !== "SELECT * FROM commands WHERE id = ?"));
      const pageIndex = prepare.mock.calls.findIndex(([sql]) => pageQuery.test(sql));
      const pageStatement = prepare.mock.results[pageIndex];
      assert.ok(pageStatement?.type === "return");
      prepared = pageStatement.value;
      const tagStore = tagStores.mock.results.at(-1);
      assert.ok(tagStore?.type === "return");
      assert.equal(tagStore.value.size, 2);
    } finally {
      prepare.mockRestore();
      reader.close();
    }
    assert.throws(() => prepared?.all(), /finalized/u);
    const tagStore = tagStores.mock.results.at(-1);
    assert.ok(tagStore?.type === "return");
    assert.equal(tagStore.value.size, 0);
  }
  try {
    for (let connection = 0; connection < 2; connection++) checkConnection();
  } finally {
    tagStores.mockRestore();
    await f.dispose();
  }
});

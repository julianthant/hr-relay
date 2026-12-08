import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, WORKFLOW_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { createAuthorityAccountingTestWorld } from "../../../support/helpers/backend/authority-accounting-world.js";

const { cleanup, openDatabase, prepareRunning, prepareWorkerSlot } = createAuthorityAccountingTestWorld();

afterEach(cleanup);

describe("polled change position", () => {
  it("returns the same key while nothing commits and follows the captured key after a commit", async () => {
    const database = await openDatabase();
    const first = database.changes.pollCapturedChangeKey();
    assert.deepEqual(first, database.changes.capturedChangeKey());
    assert.equal(database.changes.pollCapturedChangeKey(), first);
    prepareRunning(database);
    const second = database.changes.pollCapturedChangeKey();
    assert.ok(second.changeLogSeq > first.changeLogSeq);
    assert.deepEqual(second, database.changes.capturedChangeKey());
    assert.equal(database.changes.pollCapturedChangeKey(), second);
    database.withAuthorityTransaction(() => {
      assert.deepEqual(database.changes.pollCapturedChangeKey(), database.changes.capturedChangeKey());
    });
    database.close();
    assert.throws(() => database.changes.pollCapturedChangeKey(), /authority database is closed/u);
  });

  it("does not move when a claim rebuilds its temporary routes and takes no run", async () => {
    const database = await openDatabase();
    const { workerId } = prepareWorkerSlot(database);
    database.authority.runs.enqueue(QUEUED_RUN);
    const config = database.authority.runtimeConfig.get();
    assert.ok(config !== undefined);
    const { generation, settingsRevision, settingsFingerprint, configFingerprint } = config;
    const runtimeConfig = { generation, settingsRevision, settingsFingerprint, configFingerprint };
    const offered: string[] = [];
    const before = database.changeKey();
    const outcome = database.authority.runs.claimEligible(
      { workflow: WORKFLOW_ID, workerId, now: NOW, configFingerprint, runtimeConfig },
      undefined, run => { offered.push(run.envelope.runId); return false; });
    assert.equal(outcome.state, "idle");
    assert.deepEqual(offered, [QUEUED_RUN.envelope.runId]);
    assert.deepEqual(database.changeKey(), before);
  });
});

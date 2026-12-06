import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { createAuthorityAccountingTestWorld } from "../../../support/helpers/backend/authority-accounting-world.js";

const { cleanup, openDatabase, prepareRunning } = createAuthorityAccountingTestWorld();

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
});

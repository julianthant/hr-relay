import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { createAuthorityAccountingTestWorld } from "../../../support/helpers/backend/authority-accounting-world.js";

const { cleanup, openDatabase, prepareRunning } = createAuthorityAccountingTestWorld();

afterEach(cleanup);

describe("polled change position", () => {
  it("returns the same key while nothing commits and follows the captured key after a commit", async () => {
    const database = await openDatabase();
    const first = database.pollCapturedChangeKey();
    assert.deepEqual(first, database.capturedChangeKey());
    assert.equal(database.pollCapturedChangeKey(), first);
    prepareRunning(database);
    const second = database.pollCapturedChangeKey();
    assert.ok(second.changeLogSeq > first.changeLogSeq);
    assert.deepEqual(second, database.capturedChangeKey());
    assert.equal(database.pollCapturedChangeKey(), second);
    database.withAuthorityTransaction(() => {
      assert.deepEqual(database.pollCapturedChangeKey(), database.capturedChangeKey());
    });
    database.close();
    assert.throws(() => database.pollCapturedChangeKey(), /authority database is closed/u);
  });
});

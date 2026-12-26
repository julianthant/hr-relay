import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure } from "../../../../src/backend/storage/source-closure.js";
import * as snapshot from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { readFenceTree } from "../../../../src/backend/storage/sqlite/restore-fence-digest.js";
import { Tables } from "../../../../src/backend/storage/sqlite/restore-write-fences.js";

it("retains unproved closure when spill processing and index disposal both fail", () => {
  using db = new DatabaseSync(":memory:");
  for (const name of Tables) db.exec(`CREATE TABLE ${name}(id TEXT PRIMARY KEY) STRICT`);
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<8193)
    INSERT INTO run_batches SELECT CAST(i AS TEXT) FROM n`);
  const processing = new Error("synthetic spill failure");
  const closure = new AuthoritySourceClosureUnprovedError([new Error("synthetic index close failure")]);
  const create = snapshot.createRestoreFenceIndex;
  const index = vi.spyOn(snapshot, "createRestoreFenceIndex").mockImplementation(() => {
    const actual = create();
    return {
      ...actual,
      seal() { throw processing; },
      dispose() { actual.dispose(); throw closure; },
    };
  });
  try {
    assert.throws(() => readFenceTree(db), error => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [processing, closure]);
      assert.equal(error.cause, closure);
      assert.ok(hasUnprovedSourceClosure(error));
      return true;
    });
  } finally { index.mockRestore(); }
});

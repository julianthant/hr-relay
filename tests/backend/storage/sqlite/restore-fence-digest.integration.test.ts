import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it, vi } from "vitest";
import { AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure } from "../../../../src/backend/storage/source-closure.js";
import * as witness from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { withOperationProof } from "../../../../src/backend/storage/configuration/credential-safe-file.js";
import * as snapshot from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { readFenceTree } from "../../../../src/backend/storage/sqlite/restore-fence-digest.js";
import { Tables } from "../../../../src/backend/storage/sqlite/restore-write-fences.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-database-admission.js";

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
      dispose() {
        actual.dispose();
        throw closure;
      },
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

it("clears each rolled-back trigger capture before the enclosing operation proof exits", async () => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  try {
    using database = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 250, migrationOwner: "unit-test" },
      { clock: manualClock(new Date("2026-11-02T12:00:00.000Z")) });
    const begin = vi.spyOn(witness, "beginStoreWitness");
    const abort = new Error("synthetic rollback");
    const captures = new Set<Map<unknown, unknown>>();
    const write = () => database.withAuthorityTransaction(() => {
      const call = begin.mock.calls.at(-1);
      assert.ok(call);
      const [{ database: raw }] = call;
      const set = vi.spyOn(Map.prototype, "set");
      try {
        raw.exec(`INSERT INTO artifacts(id,kind,sink_id,version,payload_json,created_at)
          VALUES('aborted','generated','aborted',1,'{}','2026-11-02T12:00:00.000Z')`);
        for (const [index, [, keys]] of set.mock.calls.entries()) {
          const map = set.mock.contexts[index];
          if (map instanceof Map && keys instanceof Set && keys.has("aborted")) captures.add(map);
        }
      } finally { set.mockRestore(); }
      throw abort;
    });
    try {
      withOperationProof(() => {
        for (const attempt of [1, 2]) {
          assert.throws(write, error => error === abort);
          assert.equal(captures.size, attempt);
          for (const map of captures) assert.equal(map.size, 0);
        }
      });
    } finally { begin.mockRestore(); }
  } finally { await profile.close(); }
});

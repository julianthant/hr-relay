import assert from "node:assert/strict";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { it, vi } from "vitest";
import { AuthoritySourceClosureUnprovedError, createBrowserSourceRecovery, hasUnprovedSourceClosure } from "../../../../src/backend/storage/source-closure.js";
import * as witness from "../../../../src/backend/storage/admission/stopped-store-witness.js";
import { withOperationProof } from "../../../../src/backend/storage/configuration/credential-safe-file.js";
import * as snapshot from "../../../../src/backend/storage/sqlite/readonly-authority-snapshot.js";
import { closeFenceWriter, prepareFenceCommit, readFenceTree, releaseFenceRows } from "../../../../src/backend/storage/sqlite/restore-fence-digest.js";
import * as changes from "../../../../src/backend/storage/sqlite/authority-change-admission.js";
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

function observedSave(save: () => void) {
  const readers = [vi.spyOn(StatementSync.prototype, "get"), vi.spyOn(StatementSync.prototype, "iterate"), vi.spyOn(StatementSync.prototype, "all")];
  try {
    save();
    return readers.flatMap(reader => reader.mock.contexts.flatMap(statement => {
      assert.ok(statement instanceof StatementSync);
      const sql = statement.sourceSQL;
      return [...Tables, "exclusive_session_leases"].some(table => sql.startsWith(`SELECT * FROM ${table} `)) ? [sql] : [];
    }));
  } finally { for (const reader of readers) reader.mockRestore(); }
}

function insert(start: number, end: number) {
  return `WITH RECURSIVE n(i) AS (VALUES(${start}) UNION ALL SELECT i+1 FROM n WHERE i<${end})
    INSERT INTO artifacts(id,kind,sink_id,version,payload_json,created_at)
    SELECT CAST(i AS TEXT),'generated',CAST(i AS TEXT),1,'{}','2026-11-02T12:00:00.000Z' FROM n`;
}

function scratchArtifact(id: string, version = 1) {
  return `INSERT INTO artifacts(id,kind,workflow,source_sha256,version,payload_json,created_at)
    VALUES('${id}','imported','synthetic','${"a".repeat(64)}',${version},'{}','2026-11-02T12:00:00.000Z')`;
}

function assertChangePages(cursor: number, edits: number, save: () => void) {
  const pages = vi.spyOn(changes, "readAuthorityChanges");
  try {
    assert.deepEqual(observedSave(save), ['SELECT * FROM artifacts WHERE "id"=?']);
    const reads = pages.mock.calls.map(([, after, limit]) => [after - cursor, limit]);
    assert.deepEqual(reads, edits === 257 ? [[0, 256], [256, 256]] : [[0, 256]]);
  } finally { pages.mockRestore(); }
}

function assertGapRebuilds(database: DatabaseSync, save: (sql: string, gap?: boolean) => void, edit: string, check: () => string) {
  for (const gap of [true, false]) {
    const reads = vi.spyOn(database, "prepare");
    try {
      save(edit, gap);
      assert.ok(reads.mock.calls.some(([sql]) => sql === 'SELECT * FROM artifacts ORDER BY "id" LIMIT 256'));
    } finally { reads.mockRestore(); }
    check();
  }
}

function artifactWriter(database: ReturnType<typeof AuthorityDatabase.open>, at: string, calls: Parameters<typeof witness.beginStoreWitness>[]) {
  return (occurrence: number, edit?: (raw: DatabaseSync) => void) => database.withAuthorityTransaction(repositories => {
    const call = calls.at(-1);
    assert.ok(call);
    const raw = call[0].database;
    edit?.(raw);
    repositories.notificationHealth.put({ concern: "disk-space", active: true, occurrence, samples: [], observedAt: at, createdAt: at });
    return raw;
  });
}

it.each([32, 2049])("reads one protected row across change pages and on the next save with %i artifacts", async count => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const { admission, path } = profile;
  const at = "2026-11-02T12:00:00.000Z";
  try {
    using database = AuthorityDatabase.open({ path, busyTimeoutMs: 250, migrationOwner: "unit-test" }, { clock: manualClock(new Date(at)) });
    const store = witness.storeOwner(admission, admission.profileBinding.profileId);
    const begin = vi.spyOn(witness, "beginStoreWitness");
    try {
      const save = artifactWriter(database, at, begin.mock.calls);
      const raw = save(1, db => db.exec(insert(1, count)));
      save(2);
      let prior = witness.requireStoreWitness(store, path).fences;
      for (const [occurrence, edits] of [[3, 257], [4, 1]] as const) {
        const cursor = changes.changeLogHighWater(raw);
        const update = raw.prepare("UPDATE artifacts SET version=version+1 WHERE id='1'");
        const edit = () => {
          for (let index = 0; index < edits; index++) assert.equal(update.run().changes, 1);
          assert.equal(changes.changeLogHighWater(raw), cursor + edits);
        };
        assertChangePages(cursor, edits, () => save(occurrence, edit));
        const next = witness.requireStoreWitness(store, path).fences;
        assert.notEqual(next, prior);
        assert.equal(next, readFenceTree(raw).digest);
        prior = next;
      }
    } finally { begin.mockRestore(); }
  } finally { await profile.close(); }
});

it.each(["peer", "cursor", "gap"])("refuses admission release after writer index disposal fails on %s", async loss => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const recovery = createBrowserSourceRecovery();
  const at = "2026-11-02T12:00:00.000Z";
  try {
    using database = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 250, migrationOwner: "unit-test" },
      { clock: manualClock(new Date(at)) });
    const original = witness.beginStoreWitness;
    const begin = vi.spyOn(witness, "beginStoreWitness");
    const create = snapshot.createRestoreFenceIndex;
    const closure = new AuthoritySourceClosureUnprovedError([new Error("synthetic index disposal failure")]);
    let armed = false;
    const index = vi.spyOn(snapshot, "createRestoreFenceIndex").mockImplementation(() => {
      const actual = create();
      return {
        ...actual,
        dispose() {
          actual.dispose();
          if (armed) throw closure;
        }
      };
    });
    const save = artifactWriter(database, at, begin.mock.calls);
    try {
      save(1, raw => raw.exec(insert(1, 2049)));
      const raw = save(2);
      const high = changes.changeLogHighWater(raw);
      if (loss !== "gap") begin.mockImplementationOnce((input, cursor, version) =>
        original(input, cursor + Number(loss === "cursor"), version + Number(loss === "peer")));
      armed = true;
      const removeChange = () => {
        raw.exec(insert(2050, 2307));
        assert.equal(changes.changeLogHighWater(raw), high + 258);
        assert.equal(raw.prepare("DELETE FROM authority_changes WHERE seq=?").run(high + 257).changes, 1);
      };
      assert.throws(() => save(3, loss === "gap" ? removeChange : undefined), error => {
        assert.ok(error instanceof AuthoritySourceClosureUnprovedError);
        recovery.retain(error);
        recovery.retain(closure);
        assert.equal(raw.isTransaction, false);
        assert.equal(changes.changeLogHighWater(raw), high);
        assert.throws(() => profile.admission.release(), held => held === error);
        assert.equal(error.cause, closure);
        assert.deepEqual(error.errors, [closure]);
        return true;
      });
    } finally {
      armed = false;
      index.mockRestore();
      begin.mockRestore();
      await recovery.prove(async () => {});
    }
  } finally { await profile.close(); }
});

it.each([32, 2048, 8191, 8192, 8193])("updates only changed paths on an enrolled writer with %i retained leaves", async count => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  const { admission, path } = profile;
  try {
    using database = new DatabaseSync(path);
    const input = { admission, path, database };
    const store = witness.storeOwner(admission, admission.profileBinding.profileId);
    const save = (sql: string, gap = false) => {
      database.exec("BEGIN IMMEDIATE");
      const capture = witness.beginStoreWitness(input, changes.changeLogHighWater(database), Number(database.prepare("PRAGMA data_version").get()?.data_version));
      assert.ok(capture);
      try {
        database.exec(`${sql};
          UPDATE database_states SET authority_generation=authority_generation+1,search_state='invalid',search_generation=NULL WHERE id=1`);
        witness.commitWithStoreWitness({ ...input, capture, high: gap ? undefined : changes.changeLogHighWater(database) }, () => database.exec("COMMIT"));
      } finally {
        if (database.isTransaction) database.exec("ROLLBACK");
        releaseFenceRows(database);
      }
    };
    const check = () => {
      const digest = witness.requireStoreWitness(store, path).fences;
      assert.equal(digest, readFenceTree(database).digest);
      return digest;
    };
    try {
      const existing = readFenceTree(database).root?.leaves ?? 0;
      assert.ok(existing < count);
      const artifacts = database.prepare("SELECT count(*) AS count FROM artifacts");
      assert.equal(artifacts.get()?.count, 0);
      save(`${insert(3, count - existing)}; ${scratchArtifact("1")}; ${scratchArtifact("2")}`);
      assert.equal(artifacts.get()?.count, count - existing);
      const retained = database.prepare("SELECT * FROM artifacts WHERE id='3'").get();
      assert.equal(retained?.kind, "generated");
      let prior = check();
      const point = 'SELECT * FROM artifacts WHERE "id"=?';
      for (const sql of [insert(count + 1, count + 1), "UPDATE artifacts SET version=2 WHERE id='1'",
        "UPDATE artifacts SET version=3 WHERE id='1'", "DELETE FROM artifacts WHERE id='2'"]) {
        assert.deepEqual(observedSave(() => save(sql)), [point]);
        const next = check();
        assert.notEqual(next, prior);
        prior = next;
      }
      assert.deepEqual(observedSave(() => save(`SAVEPOINT nested;
        ${scratchArtifact("discarded")}; ROLLBACK TO nested; RELEASE nested;
        DELETE FROM artifacts WHERE id='1'; ${scratchArtifact("moved", 3)}`)), [point, point, point]);
      assert.equal(database.prepare("SELECT id FROM artifacts WHERE id IN ('1','2','discarded')").all().length, 0);
      assert.equal(database.prepare("SELECT version FROM artifacts WHERE id='moved'").get()?.version, 3);
      const moved = check();
      assert.notEqual(moved, prior);
      const edit = "UPDATE artifacts SET version=version+1 WHERE id='moved'";
      if (count === 8193) assertGapRebuilds(database, save, edit, check);
      assert.deepEqual(observedSave(() => save(edit)), [point]);
      check();
      assert.deepEqual(database.prepare("SELECT * FROM artifacts WHERE id='3'").get(), retained);
      assert.equal(artifacts.get()?.count, count - existing);
    } finally { closeFenceWriter(database); }
  } finally { await profile.close(); }
});

function syntheticHistory() {
  const db = new DatabaseSync(":memory:");
  for (const name of Tables) db.exec(`CREATE TABLE ${name}(id TEXT PRIMARY KEY) STRICT`);
  db.exec(`INSERT INTO deleted_runs VALUES ('protected');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2048)
    INSERT INTO run_batches SELECT CAST(i AS TEXT) FROM n`);
  return db;
}

it.each(["rollback", "unsettled commit"])("discards modified paths after %s and refuses stale settlement", outcome => {
  using db = syntheticHistory();
  try {
    const original = prepareFenceCommit(db, 0, 1);
    original.finish(1).settled("original");
    db.exec("BEGIN IMMEDIATE");
    const write = prepareFenceCommit(db, 1, 1);
    assert.equal(write.publication, "original");
    assert.equal(db.prepare("UPDATE run_batches SET id='changed' WHERE id='1'").run().changes, 1);
    const next = write.finish(2);
    assert.notEqual(next.digest, original.digest);
    assert.equal(next.digest, readFenceTree(db).digest);
    db.exec(outcome === "rollback" ? "ROLLBACK" : "COMMIT");
    releaseFenceRows(db);
    assert.throws(() => next.settled("late"), /restore-fence-custody-lost/u);
    const rebuilt = prepareFenceCommit(db, 1, 1);
    assert.equal(rebuilt.publication, undefined);
    assert.equal(rebuilt.digest, readFenceTree(db).digest);
  } finally { closeFenceWriter(db); }
});

it("rejects substituted path summaries and retains failed writer index closure", () => {
  using db = syntheticHistory();
  const create = snapshot.createRestoreFenceIndex;
  const closure = new AuthoritySourceClosureUnprovedError([new Error("synthetic writer index close failure")]);
  const index = vi.spyOn(snapshot, "createRestoreFenceIndex").mockImplementation(() => {
    const actual = create();
    return {
      ...actual,
      readPath: () => "[]",
      dispose() {
        actual.dispose();
        throw closure;
      }
    };
  });
  try {
    const original = prepareFenceCommit(db, 0, 1);
    original.finish(1).settled("original");
    const capture = prepareFenceCommit(db, 1, 1);
    db.exec("DELETE FROM run_batches WHERE id='1'");
    assert.throws(() => capture.finish(2), /restore-fence-path-invalid/u);
    assert.throws(() => releaseFenceRows(db), error => error === closure && hasUnprovedSourceClosure(error));
  } finally {
    index.mockRestore();
    closeFenceWriter(db);
  }
});

it("keeps sealed evidence immutable through the path operations", () => {
  const index = snapshot.createRestoreFenceIndex();
  try {
    index.writePath("a", "prior");
    index.seal();
    assert.throws(() => index.writePath("a", "changed"));
    assert.throws(() => index.deletePath("a"));
    assert.equal(index.readPath("a"), "prior");
  } finally { index.dispose(); }
});

it.each(["peer", "cursor", "restart", "trigger"])("rereads indexed history after losing %s custody", loss => {
  using db = syntheticHistory();
  try {
    const first = prepareFenceCommit(db, 0, 1);
    first.finish(1).settled("first");
    if (loss === "restart") closeFenceWriter(db);
    const reads = vi.spyOn(db, "prepare");
    try {
      const write = prepareFenceCommit(db, loss === "cursor" ? 2 : 1, loss === "peer" ? 2 : 1);
      assert.equal(write.publication, loss === "trigger" ? "first" : undefined);
      if (loss === "trigger") db.exec("DROP TRIGGER temp.relay_fence_run_batches_DELETE");
      db.exec("DELETE FROM run_batches WHERE id='1'");
      const next = write.finish(3);
      assert.equal(reads.mock.calls.filter(([sql]) => sql === 'SELECT * FROM run_batches ORDER BY "id" LIMIT 256').length, 1);
      assert.equal(next.digest, readFenceTree(db).digest);
      next.settled("next");
    } finally { reads.mockRestore(); }
  } finally { closeFenceWriter(db); }
});

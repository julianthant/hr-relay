import { withOperationProof } from "../../../../src/backend/storage/configuration/credential-safe-file.js";
import { closeFenceWriter, prepareFenceCommit, readFenceTree, trackFenceRows } from "../../../../src/backend/storage/sqlite/restore-fence-digest.js";
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { it, vi } from "vitest";
import {
  captureRestoreWriteFenceProof,
  readRestoreWriteFences,
  readUnresolvedRestoreWrites,
} from "../../../../src/backend/storage/sqlite/restore-write-fences.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { ATOMIC_WRITE_COMMIT, UUID_5, WRITE_ATTEMPT, WRITE_INTENT_ATTEMPTING } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { detachBoundFixtureWorkers } from "../../../support/helpers/synthetic-database-admission.js";
import { fenceWriteFixture } from "../../../support/helpers/write-fence-fixture.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import { atomicWriteCheckpoint, currentAtomicWriteFixture, seedAtomicWriteOwner } from "../../../support/helpers/timeline-write-fixture.js";
import { restoreSchema56LogTables } from "../../../support/fixtures/storage/historical-recent-schema.js";

const capture = (database: DatabaseSync) => captureRestoreWriteFenceProof(read => read(database));

function countedRows(database: DatabaseSync) {
  const rows = new Map<string, number>();
  const source = {
    prepare(sql: string) {
      const statement = database.prepare(sql);
      const table = / FROM (\w+)/u.exec(sql)?.[1] ?? "";
      return {
        all: (...values: (string | number)[]) => statement.all(...values),
        get(...values: (string | number)[]) {
          if (values.length) rows.set(table, (rows.get(table) ?? 0) + 1);
          return statement.get(...values);
        },
        columns: () => statement.columns(),
        *iterate(...values: (string | number)[]) {
          for (const row of statement.iterate(...values)) {
            rows.set(table, (rows.get(table) ?? 0) + 1);
            yield row;
          }
        },
      };
    },
  };
  return { rows, source };
}

function authority(resultKey: "id" | "run_id" = "id") {
  const database = new DatabaseSync(":memory:");
  for (const table of ["settings_snapshots", "run_batches", "run_requests", "run_delegations", "delegation_dependencies",
    "diagnostic_snapshots", "diagnostic_files", "run_checkpoints", "gate_results", "run_failures", "run_receipts", "commands", "command_audits"]) {
    database.exec(`CREATE TABLE ${table}(id TEXT PRIMARY KEY, payload_json TEXT NOT NULL) STRICT`);
  }
  database.exec(`
    CREATE TABLE deleted_runs(run_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL) STRICT;
    CREATE TABLE write_intents(id TEXT PRIMARY KEY, status TEXT NOT NULL, generation INTEGER NOT NULL, run_id TEXT, payload_json TEXT NOT NULL) STRICT;
    CREATE TABLE write_attempts(id TEXT PRIMARY KEY, intent_id TEXT NOT NULL, generation INTEGER NOT NULL, run_id TEXT NOT NULL, payload_json TEXT NOT NULL) STRICT;
    CREATE TABLE runs(id TEXT PRIMARY KEY, state TEXT NOT NULL, lifecycle_json TEXT NOT NULL) STRICT;
    CREATE TABLE artifacts(id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload_json TEXT NOT NULL) STRICT;
    CREATE TABLE timeline_events(cursor INTEGER PRIMARY KEY, operation_id TEXT, payload_json TEXT NOT NULL) STRICT;
    CREATE TABLE run_results(${resultKey} TEXT PRIMARY KEY, payload_json TEXT NOT NULL) STRICT;
  `);
  return database;
}

function retainEvidence(db: DatabaseSync) {
  db.prepare("INSERT INTO deleted_runs VALUES (?,?)").run("tombstone", "{ }");
  db.prepare("INSERT INTO run_results VALUES (?,?)").run("run", '{"result":"retained"}');
  db.prepare("INSERT INTO timeline_events VALUES (?,NULL,?)").run(12, "{}");
  db.prepare("INSERT INTO timeline_events VALUES (?,NULL,?)").run(2, "{}");
  const command = db.prepare("INSERT INTO commands VALUES (?,?)");
  command.run("\uE000", '{"text":"synthetic"}');
  command.run("\u{10000}", '{"text":"synthetic"}');
}

function holdLease(db: DatabaseSync) {
  db.exec(`CREATE TABLE exclusive_session_leases(id TEXT PRIMARY KEY, generation INTEGER, worker_id TEXT,
    worker_lease_generation INTEGER, session_id TEXT, acquired_at TEXT, released_at TEXT) STRICT`);
  db.prepare("INSERT INTO exclusive_session_leases VALUES(?,?,?,?,?,?,NULL)").run(
    "a".repeat(64), 1, "onbase-worker-1", 1, "11111111-1111-4111-8111-111111111111", "2026-11-02T12:00:00.000Z");
}

it.each(["id", "run_id"] as const)("preserves the journal digest and compares exact rows for a result table keyed by %s", key => {
  using original = authority(key);
  using candidate = authority(key);
  retainEvidence(original);
  retainEvidence(candidate);
  candidate.prepare("INSERT INTO timeline_events VALUES (?,NULL,?)").run(3, "{}");
  original.exec("PRAGMA query_only=ON; BEGIN");
  candidate.exec("PRAGMA query_only=ON; BEGIN");
  const digest = sha256Hex(canonicalJsonStringify(readRestoreWriteFences(original)));
  using proof = capture(original);
  assert.equal(proof.digest, digest);
  assert.doesNotThrow(() => proof.assertPreservedBy(candidate));
  assert.doesNotThrow(() => proof.assertCurrent(original));
  assert.throws(() => proof.assertCurrent(candidate), /restore-write-fences-changed/u);
  original.exec("ROLLBACK; PRAGMA query_only=OFF");
  candidate.exec("ROLLBACK; PRAGMA query_only=OFF");
  candidate.exec(`UPDATE run_results SET payload_json='{}' WHERE ${key}='run'`);
  assert.throws(() => proof.assertPreservedBy(candidate), /restore-would-weaken-write-evidence:run_results/u);
  original.exec("INSERT INTO commands VALUES ('changed','{}')");
  assert.throws(() => proof.assertCurrent(original), /restore-write-fences-changed/u);
});

it("retains only held leases and refuses a candidate that lost the lease table", () => {
  using original = authority();
  using candidate = authority();
  using empty = capture(original);
  assert.equal(empty.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(original))));
  holdLease(original);
  using proof = capture(original);
  assert.equal(proof.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(original))));
  assert.throws(() => proof.assertPreservedBy(candidate), /restore-would-weaken-write-evidence:exclusive_session_leases/u);
  holdLease(candidate);
  assert.doesNotThrow(() => proof.assertPreservedBy(candidate));
  candidate.exec("UPDATE exclusive_session_leases SET released_at = acquired_at");
  assert.throws(() => proof.assertPreservedBy(candidate), /restore-would-weaken-write-evidence:exclusive_session_leases/u);
});

it("refuses losing an unresolved write even when the candidate has no evidence comparison rows", () => {
  using original = authority();
  using candidate = authority();
  const intent = WRITE_INTENT_ATTEMPTING;
  original.prepare("INSERT INTO write_intents VALUES (?,?,?,?,?)").run(
    intent.writeIntentId, intent.status, intent.generation, intent.runId, JSON.stringify(intent));
  using proof = capture(original);
  assert.equal(proof.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(original))));
  assert.throws(() => proof.assertPreservedBy(candidate), /restore-would-lose-unresolved-write/u);
});

it("accepts additional unresolved writes but refuses weakened intent, attempt and artifact evidence", () => {
  using original = authority();
  using candidate = authority();
  const intent = WRITE_INTENT_ATTEMPTING;
  const attempt = WRITE_ATTEMPT;
  for (const db of [original, candidate]) {
    db.prepare("INSERT INTO write_intents VALUES (?,?,?,?,?)").run(
      intent.writeIntentId, intent.status, intent.generation, intent.runId, JSON.stringify(intent));
    db.prepare("INSERT INTO write_attempts VALUES (?,?,?,?,?)").run(
      attempt.writeAttemptId, attempt.writeIntentId, attempt.generation, attempt.runId, JSON.stringify(attempt));
    db.exec("INSERT INTO artifacts VALUES ('receipt', 'generated', '{}')");
  }
  const more = { ...intent, writeIntentId: UUID_5 };
  candidate.prepare("INSERT INTO write_intents VALUES (?,?,?,?,?)").run(
    more.writeIntentId, more.status, more.generation, more.runId, JSON.stringify(more));
  using proof = capture(original);
  assert.doesNotThrow(() => proof.assertPreservedBy(candidate));
  const retainedDigest = sha256Hex(canonicalJsonStringify(readRestoreWriteFences(candidate)));
  for (const table of ["write_intents", "write_attempts", "artifacts"] as const) {
    candidate.exec("SAVEPOINT evidence");
    if (table === "write_intents") {
      const changed = { ...intent, version: intent.version + 1 };
      candidate.prepare("UPDATE write_intents SET payload_json=? WHERE id=?")
        .run(JSON.stringify(changed), changed.writeIntentId);
    } else {
      candidate.exec(`DELETE FROM ${table}`);
    }
    assert.throws(() => proof.assertPreservedBy(candidate), {
      message: `restore-would-weaken-write-evidence:${table}`,
    });
    assert.notEqual(sha256Hex(canonicalJsonStringify(readRestoreWriteFences(candidate))), retainedDigest);
    candidate.exec("ROLLBACK TO evidence; RELEASE evidence");
  }
});

it.each([
  ["timeline_events", `INSERT INTO timeline_events VALUES (1,NULL,'{"event":{"t":"transaction.fenced"}}')`],
  ["deleted_runs", "INSERT INTO deleted_runs VALUES ('tombstone','{}')"],
  ["artifacts", "INSERT INTO artifacts VALUES ('receipt','generated','{}')"],
])("refuses losing standalone %s evidence and accepts it when the source had none", (table, seed) => {
  using original = authority();
  using candidate = authority();
  using empty = capture(original);
  original.exec(seed);
  using proof = capture(original);
  assert.throws(() => proof.assertPreservedBy(candidate), { message: `restore-would-weaken-write-evidence:${table}` });
  assert.doesNotThrow(() => empty.assertPreservedBy(original));
});

it("reads unresolved IDs without comparison rows and preserves malformed-fence refusals", () => {
  using db = authority();
  const attempt = WRITE_ATTEMPT;
  db.prepare("INSERT INTO write_attempts VALUES (?,?,?,?,?)").run(
    attempt.writeAttemptId, attempt.writeIntentId, attempt.generation, attempt.runId, JSON.stringify(attempt));
  db.prepare("INSERT INTO runs VALUES (?,?,?)").run("run", "parked-write",
    JSON.stringify({ lifecycle: { state: "parked-write", writeIntentId: attempt.writeIntentId } }));
  assert.deepEqual(readUnresolvedRestoreWrites(db), [attempt.writeIntentId]);
  using candidate = authority();
  using proof = capture(db);
  assert.throws(() => proof.assertPreservedBy(candidate), /restore-would-lose-unresolved-write/u);
  db.prepare("INSERT INTO timeline_events VALUES (?,NULL,?)").run(1, "malformed JSON");
  assert.throws(() => readUnresolvedRestoreWrites(db), SyntaxError);
  db.exec("DELETE FROM timeline_events");
  db.exec("UPDATE runs SET state='terminal'");
  assert.throws(() => readUnresolvedRestoreWrites(db), /restore-run-fence-record-invalid/u);
  db.exec("UPDATE runs SET state='parked-write'; DROP TABLE run_results");
  assert.throws(() => readUnresolvedRestoreWrites(db), /no such table: run_results/u);
});

it("refuses an unreadable row in a present comparison table before account removal", () => {
  using db = authority();
  retainEvidence(db);
  db.exec("ALTER TABLE run_batches ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK(version>0)");
  db.exec("INSERT INTO run_batches VALUES ('batch', '{}', 9007199254740992)");
  assert.throws(() => readRestoreWriteFences(db), { code: "ERR_OUT_OF_RANGE" });
  assert.throws(() => readUnresolvedRestoreWrites(db), { code: "ERR_OUT_OF_RANGE" });
});


it("owns a private indexed witness and removes it on disposal or a failed source close", () => {
  using original = authority();
  retainEvidence(original);
  const ownIndexes = () => readdirSync(tmpdir()).filter(name => name.startsWith(`relay-readonly-authority-pid${process.pid}-fences-`));
  const before = ownIndexes();
  {
    using proof = capture(original);
    const active = ownIndexes().filter(name => !before.includes(name));
    assert.equal(active.length, 1);
    const [name] = active;
    assert.ok(name);
    const folder = join(tmpdir(), name);
    assert.deepEqual(readdirSync(folder), ["fences.sqlite"]);
    if (process.platform !== "win32") assert.equal(statSync(folder).mode & 0o777, 0o700);
    assert.equal(proof.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(original))));
  }
  assert.deepEqual(ownIndexes(), before);
  assert.throws(() => captureRestoreWriteFenceProof(read => {
    read(original);
    throw new Error("unproved source close");
  }), /unproved source close/u);
  assert.deepEqual(ownIndexes(), before);
});

it("matches a schema-56 backup's evidence in timeline_events across the log cutover and refuses it changed", async () => {
  const profile = await createBoundProfileFixture({ sharedMachine: true });
  try {
    const commit = currentAtomicWriteFixture(ATOMIC_WRITE_COMMIT);
    const database = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 500, migrationOwner: "restore-fence-cutover" },
      { clock: manualClock(new Date("2026-09-08T12:00:00.000Z")) });
    try {
      seedAtomicWriteOwner(database, commit, profile.path);
      fenceWriteFixture(database, { intent: WRITE_INTENT_ATTEMPTING, attempt: WRITE_ATTEMPT });
      database.writes.commitWriteAttempt(commit, atomicWriteCheckpoint(commit));
    } finally { detachBoundFixtureWorkers(database); database.close(); }
    const backupPath = join(profile.stateRoot, "predecessor-backup.sqlite");
    {
      using source = new DatabaseSync(profile.path, { readOnly: true });
      await backup(source, backupPath);
    }
    using predecessor = new DatabaseSync(backupPath);
    restoreSchema56LogTables(predecessor);
    assert.equal(predecessor.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='run_evidence'").get()?.n, 0);
    using current = new DatabaseSync(profile.path, { readOnly: true });
    using proof = capture(current);
    assert.doesNotThrow(() => proof.assertPreservedBy(predecessor));
    for (const row of predecessor.prepare("SELECT name FROM sqlite_schema WHERE type='trigger' AND tbl_name='timeline_events'").all()) {
      predecessor.exec(`DROP TRIGGER "${String(row.name)}"`);
    }
    predecessor.exec("UPDATE timeline_events SET recorded_at='2099-01-01T00:00:00.000Z' WHERE kind='operation-confirmed'");
    assert.throws(() => proof.assertPreservedBy(predecessor), /restore-would-weaken-write-evidence:run_evidence/u);
  } finally { await profile.close(); }
});

it("preserves the exact digest and a late parked write across text and numeric keyset pages", () => {
  using db = authority();
  const run = db.prepare("INSERT INTO runs VALUES (?,?,?)"), event = db.prepare("INSERT INTO timeline_events VALUES (?,NULL,?)");
  for (let i = 0; i < 550; i++) {
    run.run(String(i), "queued", JSON.stringify({ lifecycle: { state: "queued" } }));
    event.run(i, "{}");
  }
  const writeIntentId = WRITE_ATTEMPT.writeIntentId;
  run.run("z", "parked-write", JSON.stringify({ lifecycle: { state: "parked-write", writeIntentId } }));
  event.run(1000, JSON.stringify({ t: "transaction.fenced" }));
  using proof = captureRestoreWriteFenceProof(read => read({
    prepare(sql) {
      if (/ FROM (?:runs|timeline_events)\b/u.test(sql)) assert.match(sql, / LIMIT (?:0|256)$/u);
      return db.prepare(sql);
    },
  }));
  assert.deepEqual(readUnresolvedRestoreWrites(db), [writeIntentId]);
  assert.equal(proof.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(db))));
  db.exec("DELETE FROM timeline_events WHERE cursor=1000");
  assert.throws(() => proof.assertPreservedBy(db), /restore-would-weaken-write-evidence/u);
});

it("keeps the committed tree across rollback, replacement, cascades and key changes", () => {
  using db = authority();
  retainEvidence(db);
  db.exec(`CREATE UNIQUE INDEX unique_batch ON run_batches(payload_json);
    DROP TABLE run_requests;
    CREATE TABLE run_requests(id TEXT PRIMARY KEY REFERENCES run_batches(id) ON UPDATE CASCADE ON DELETE CASCADE) STRICT;
    INSERT INTO run_batches VALUES ('first','{}');
    INSERT INTO run_requests VALUES ('first')`);
  let prior = readFenceTree(db);
  for (const [sql, rollback] of [
    ["UPDATE run_batches SET id='second'", false],
    ["DELETE FROM run_batches", true],
    ["INSERT OR REPLACE INTO run_batches VALUES ('third','{}')", false],
    ["INSERT INTO run_results VALUES ('new','{}')", false],
    ["UPDATE run_results SET payload_json='[1]' WHERE id='new'", false],
    ["DELETE FROM run_results", true],
    ["DELETE FROM run_results WHERE id='run'", false],
    ["DELETE FROM deleted_runs", false],
  ] as const) {
    db.exec("BEGIN IMMEDIATE");
    const finish = trackFenceRows(db, prior);
    db.exec(sql);
    const next = finish();
    assert.notEqual(next.digest, prior.digest);
    assert.equal(next.digest, readFenceTree(db).digest);
    db.exec(rollback ? "ROLLBACK" : "COMMIT");
    if (!rollback) prior = next;
    assert.equal(prior.digest, readFenceTree(db).digest);
    using proof = capture(db);
    assert.equal(proof.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(db))));
  }
});

it("preserves the indexed digest when a protected table exceeds the in-memory budget", () => {
  using db = authority();
  retainEvidence(db);
  db.prepare("INSERT INTO run_batches VALUES (?,?)").run("large", "x".repeat(4 * 1024 * 1024));
  const before = readFenceTree(db);
  const finish = trackFenceRows(db, before);
  db.exec("DELETE FROM run_results");
  const after = finish();
  assert.notEqual(after.digest, before.digest);
  assert.equal(after.digest, readFenceTree(db).digest);
});

it.each([
  ["row text", "x".repeat(1024 * 1024), 6],
  ["encoded bytes", "\u8a9e".repeat(1024 * 1024), 3],
])("reads a table once when its %s exceed the in-memory budget", (_size, text, count) => {
  using db = authority();
  retainEvidence(db);
  const insert = db.prepare("INSERT INTO run_checkpoints VALUES (?,?)");
  for (let row = 0; row < count; row++) insert.run(`checkpoint-${row}`, text);
  const { rows, source } = countedRows(db);
  const { digest } = readFenceTree(source);
  assert.equal(rows.get("run_checkpoints"), count);
  assert.equal(rows.get("commands"), 2);
  assert.equal(digest, readFenceTree(db).digest);
  using proof = capture(db);
  assert.equal(proof.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(db))));
});

function retainWrites(db: DatabaseSync) {
  const intent = WRITE_INTENT_ATTEMPTING, attempt = WRITE_ATTEMPT;
  db.prepare("INSERT INTO write_intents VALUES (?,?,?,?,?)").run(
    intent.writeIntentId, intent.status, intent.generation, intent.runId, JSON.stringify(intent));
  db.prepare("INSERT INTO write_attempts VALUES (?,?,?,?,?)").run(
    attempt.writeAttemptId, attempt.writeIntentId, attempt.generation, attempt.runId, JSON.stringify(attempt));
}

it.each([3, 550])("reads one changed run among %i retained runs", count => {
  using db = authority();
  retainEvidence(db);
  retainWrites(db);
  const insert = db.prepare("INSERT INTO runs VALUES (?,'queued',?)");
  for (let id = 0; id < count; id++) insert.run(String(id), JSON.stringify({ lifecycle: { state: "queued" } }));
  const { rows, source } = countedRows(db);
  const first = readFenceTree(source);
  for (const table of ["write_intents", "write_attempts", "timeline_events", "runs"]) assert.ok(rows.has(table), table);
  const finish = trackFenceRows(db, first);
  db.prepare("UPDATE runs SET state='parked-write', lifecycle_json=? WHERE id='2'")
    .run(JSON.stringify({ lifecycle: { state: "parked-write", writeIntentId: UUID_5 } }));
  rows.clear();
  const second = finish(source);
  assert.deepEqual(Object.fromEntries(rows), { runs: 1 });
  assert.notEqual(second.digest, first.digest);
  assert.equal(second.digest, readFenceTree(db).digest);
});

it("skips unchanged large rows and reads only deleted or reinserted keys", () => {
  using db = authority();
  retainEvidence(db);
  db.prepare("INSERT INTO runs VALUES ('run','queued',?)").run(JSON.stringify({ lifecycle: { state: "queued" } }));
  const insert = db.prepare("INSERT INTO run_checkpoints VALUES (?,?)");
  const fill = (from: number) => {
    for (let row = from; row < 6; row++) insert.run(`checkpoint-${row}`, "x".repeat(1024 * 1024));
  };
  const { rows, source } = countedRows(db);
  fill(0);
  let prior = readFenceTree(source);
  assert.equal(rows.get("run_checkpoints"), 6);
  const save = (change: () => void, checkpointReads: number | undefined) => {
    const finish = trackFenceRows(db, prior);
    change();
    rows.clear();
    prior = finish(source);
    assert.equal(rows.get("run_checkpoints"), checkpointReads);
    assert.equal(prior.digest, readFenceTree(db).digest);
  };
  const changeRun = (state: string) => {
    db.prepare("UPDATE runs SET state=?, lifecycle_json=?").run(state, JSON.stringify({ lifecycle: { state } }));
  };
  save(() => changeRun("running"), undefined);
  save(() => db.exec("DELETE FROM run_checkpoints WHERE id>='checkpoint-3'"), 3);
  save(() => changeRun("queued"), undefined);
  save(() => fill(3), 3);
});

it("follows a change in every table that decides what the digest protects", () => {
  using db = authority();
  holdLease(db);
  let prior = readFenceTree(db);
  const follow = (table: string, change: () => void) => {
    const finish = trackFenceRows(db, prior);
    change();
    const next = finish();
    using proof = capture(db);
    assert.equal(proof.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(db))), table);
    assert.equal(next.digest, readFenceTree(db).digest, table);
    assert.notEqual(next.digest, prior.digest, table);
    prior = next;
  };
  const parked = JSON.stringify({ lifecycle: { state: "parked-write", writeIntentId: UUID_5 } });
  for (const [table, sql] of [
    ["exclusive_session_leases", "UPDATE exclusive_session_leases SET released_at=acquired_at"],
    ["artifacts", "INSERT INTO artifacts VALUES ('receipt','generated','{}')"],
    ["artifacts", "DELETE FROM artifacts"],
    ["timeline_events", `INSERT INTO timeline_events VALUES (1,NULL,'{"t":"transaction.fenced"}')`],
    ["timeline_events", "DELETE FROM timeline_events"],
    ["runs", `INSERT INTO runs VALUES ('run','parked-write','${parked}')`],
    ["runs", "DELETE FROM runs"],
    ["deleted_runs", "INSERT INTO deleted_runs VALUES ('tombstone','{}')"],
  ] as const) follow(table, () => { db.exec(sql); });
  const intent = WRITE_INTENT_ATTEMPTING, attempt = WRITE_ATTEMPT;
  follow("write_attempts", () => {
    db.prepare("INSERT INTO write_attempts VALUES (?,?,?,?,?)").run(
      attempt.writeAttemptId, attempt.writeIntentId, attempt.generation, attempt.runId, JSON.stringify(attempt));
  });
  follow("write_intents", () => {
    db.prepare("INSERT INTO write_intents VALUES (?,?,?,?,?)").run(
      intent.writeIntentId, intent.status, intent.generation, intent.runId, JSON.stringify(intent));
  });
});

it.each(["timeline_events", "run_evidence"])("tracks each protected table with %s as the evidence source", evidence => {
  using db = authority("run_id");
  holdLease(db);
  retainWrites(db);
  retainEvidence(db);
  db.exec(`INSERT INTO artifacts VALUES ('receipt','generated','{}');
    INSERT INTO runs VALUES ('run','queued','{"lifecycle":{"state":"queued"}}')`);
  if (evidence === "run_evidence") db.exec("ALTER TABLE timeline_events RENAME TO run_evidence");
  const { tables } = readFenceTree(db);
  assert.equal(tables.length, 21);
  for (const { name } of tables) {
    if (!db.prepare(`SELECT 1 FROM ${name}`).get()) db.exec(`INSERT INTO ${name} VALUES ('key','{}')`);
    db.exec(`CREATE TEMP TABLE original_${name} AS SELECT * FROM ${name}`);
  }
  let prior = readFenceTree(db);
  const save = (sql: string) => {
    const finish = trackFenceRows(db, prior);
    db.exec(sql);
    const next = finish();
    assert.equal(next.digest, readFenceTree(db).digest, sql);
    assert.notEqual(next.digest, prior.digest, sql);
    prior = next;
  };
  for (const { name, key } of tables) {
    const move = new Map([
      ["write_intents", `id='${UUID_5}', payload_json=json_set(payload_json,'$.writeIntentId','${UUID_5}')`],
      ["write_attempts", `id='${UUID_5}', payload_json=json_set(payload_json,'$.writeAttemptId','${UUID_5}')`],
      ["exclusive_session_leases", `id='${"b".repeat(64)}'`],
      [evidence, "cursor=cursor+100"],
    ]).get(name) ?? `${key}=${key}||'-moved'`;
    save(`UPDATE ${name} SET ${move}`);
    save(`DELETE FROM ${name}`);
    save(`INSERT INTO ${name} SELECT * FROM original_${name}`);
    const field = name === "runs" ? "lifecycle_json" : "payload_json";
    const edit = name === "exclusive_session_leases" ? "generation=generation+1" : `${field}=${field}||' '`;
    save(`UPDATE ${name} SET ${edit}`);
    save(`INSERT OR REPLACE INTO ${name} SELECT * FROM original_${name}`);
  }
});

it("rebuilds the complete tree when a capture trigger disappears during a save", () => {
  using db = authority();
  retainEvidence(db);
  const prior = readFenceTree(db);
  const finish = trackFenceRows(db, prior);
  db.exec("DROP TRIGGER temp.relay_fence_commands_DELETE; DELETE FROM commands");
  const { source, rows } = countedRows(db);
  const next = finish(source);
  assert.equal(rows.get("timeline_events"), 2);
  assert.equal(next.digest, readFenceTree(db).digest);
  assert.notEqual(next.digest, prior.digest);
});

it("reads final keys after a savepoint rollback inside a committed write", () => {
  using db = authority();
  retainEvidence(db);
  const prior = readFenceTree(db);
  db.exec("BEGIN IMMEDIATE");
  const finish = trackFenceRows(db, prior);
  db.exec(`UPDATE run_results SET payload_json='outer';
    SAVEPOINT nested;
    UPDATE run_results SET id='discarded', payload_json='inner';
    DELETE FROM commands;
    ROLLBACK TO nested;
    RELEASE nested;
    INSERT INTO run_batches VALUES ('kept','{}')`);
  const { rows, source } = countedRows(db);
  const next = finish(source);
  db.exec("COMMIT");
  assert.deepEqual(Object.fromEntries(rows), { run_results: 2, commands: 2, run_batches: 1 });
  assert.notEqual(next.digest, prior.digest);
  assert.equal(next.digest, readFenceTree(db).digest);
});

function fullTreeDigest(db: DatabaseSync, tables: ReturnType<typeof readFenceTree>["tables"]) {
  const sha = (input: string) => hash("sha256", input);
  const leaves = tables.flatMap(({ name, key }) => db.prepare(`SELECT * FROM ${name}`).all().map(row => {
    const path = sha(JSON.stringify([name, row[key]]));
    return { path, digest: sha("row:" + path + canonicalJsonStringify(row)) };
  }));
  function digest(rows: typeof leaves, depth: number): string {
    if (rows.length === 1) return rows[0].digest;
    const groups = Map.groupBy(rows, row => row.path.charAt(depth));
    const children = [...groups.keys()].sort().map(key => digest(groups.get(key)!, depth + 1));
    return children.length === 1 ? children[0] : sha("branch:" + children.join(""));
  }
  return sha("restore-fences:v2:" + JSON.stringify(tables.map(table => table.name)) + digest(leaves, 0));
}

it("drops an oversized tree without dropping any protected rows", () => {
  using db = authority();
  retainEvidence(db);
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<8192)
    INSERT INTO run_batches SELECT CAST(i AS TEXT),'{}' FROM n`);
  const prior = readFenceTree(db);
  assert.equal(prior.root, undefined);
  assert.equal(prior.digest, fullTreeDigest(db, prior.tables));
  const finish = trackFenceRows(db, prior);
  db.exec("UPDATE run_batches SET payload_json='changed' WHERE id='8192'");
  const { rows, source } = countedRows(db);
  const next = finish(source);
  assert.equal(rows.get("run_batches"), 8192);
  assert.notEqual(next.digest, prior.digest);
  assert.equal(next.digest, readFenceTree(db).digest);
  const shrink = trackFenceRows(db, next);
  db.exec("DELETE FROM run_batches WHERE CAST(id AS INTEGER)>8000");
  const small = shrink();
  assert.ok(small.root);
  assert.equal(small.digest, readFenceTree(db).digest);
  const grow = trackFenceRows(db, small);
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(8001) UNION ALL SELECT i+1 FROM n WHERE i<8192)
    INSERT INTO run_batches SELECT CAST(i AS TEXT),'{}' FROM n`);
  const restored = grow();
  assert.equal(restored.root, undefined);
  assert.equal(restored.digest, prior.digest);
});

it.each(["finish", "gap", "abort"])("releases captured keys at the 8192-leaf budget on %s", outcome => {
  using db = authority();
  db.prepare("INSERT INTO deleted_runs VALUES (?,?)").run("tombstone", "{}");
  db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<7999)
    INSERT INTO run_batches SELECT CAST(i AS TEXT),'{}' FROM n`);
  assert.equal(readFenceTree(db).root?.leaves, 8000);
  const changes = new Set<Map<unknown, unknown>>();
  const abort = new Error("synthetic rollback");
  const write = () => withOperationProof(() => {
    db.exec("BEGIN IMMEDIATE");
    const capture = prepareFenceCommit(db, 0, 1);
    const set = vi.spyOn(Map.prototype, "set");
    try {
      db.exec(`WITH RECURSIVE n(i) AS (VALUES(8000) UNION ALL SELECT i+1 FROM n WHERE i<8191)
        INSERT INTO run_batches SELECT CAST(i AS TEXT),'{}' FROM n`);
      for (const [index, [, keys]] of set.mock.calls.entries()) {
        const map = set.mock.contexts[index];
        if (map instanceof Map && keys instanceof Set && keys.has("8191")) changes.add(map);
      }
    } finally { set.mockRestore(); }
    assert.equal(changes.size, 1);
    if (outcome === "abort") {
      db.exec("ROLLBACK");
      throw abort;
    }
    const next = capture.finish(outcome === "gap" ? undefined : 1);
    for (const map of changes) assert.equal(map.size, 0);
    db.exec("COMMIT");
    next.settled("publication");
    const expected = readFenceTree(db);
    assert.equal(expected.root?.leaves, 8192);
    assert.equal(next.digest, expected.digest);
  });
  try {
    if (outcome === "abort") assert.throws(write, error => error === abort);
    else write();
    for (const map of changes) assert.equal(map.size, 0);
  } finally { closeFenceWriter(db); }
});

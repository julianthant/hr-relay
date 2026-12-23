import assert from "node:assert/strict";
import { readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { it } from "vitest";
import {
  captureRestoreWriteFenceProof,
  readRestoreWriteFences,
  advanceRestoreFenceDigest,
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
        get: (...values: (string | number)[]) => statement.get(...values),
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

it("keeps the full restore digest across protected changes and rollback without rescanning unchanged tables", () => {
  using db = authority();
  retainEvidence(db);
  const statements: string[] = [];
  const source = {
    prepare(sql: string) {
      statements.push(sql);
      return db.prepare(sql);
    },
  };
  let prior = advanceRestoreFenceDigest(source, new Set());
  assert.equal(prior.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(db))));
  for (const [sql, rollback] of [
    ["INSERT INTO run_results VALUES ('new','{}')", false],
    ["UPDATE run_results SET payload_json='[1]' WHERE id='new'", false],
    ["DELETE FROM run_results", true],
    ["DELETE FROM run_results WHERE id='run'", false],
  ] as const) {
    db.exec("BEGIN IMMEDIATE");
    db.exec(sql);
    statements.length = 0;
    const next = advanceRestoreFenceDigest(source, new Set(["run_results"]), prior);
    assert.ok(!statements.some(statement => statement.startsWith("SELECT * FROM commands ")));
    assert.notEqual(next.digest, prior.digest);
    assert.equal(next.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(db))));
    db.exec(rollback ? "ROLLBACK" : "COMMIT");
    if (!rollback) prior = next;
    using proof = capture(db);
    assert.equal(prior.digest, proof.digest);
  }
  db.exec("DELETE FROM deleted_runs");
  const empty = advanceRestoreFenceDigest(source, new Set(["deleted_runs"]), prior);
  assert.equal(empty.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(db))));
});

it("preserves the indexed digest when a protected table exceeds the in-memory budget", () => {
  using db = authority();
  retainEvidence(db);
  db.prepare("INSERT INTO run_batches VALUES (?,?)").run("large", "x".repeat(4 * 1024 * 1024));
  const before = advanceRestoreFenceDigest(db, new Set());
  assert.equal(before.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(db))));
  db.exec("DELETE FROM run_results");
  const after = advanceRestoreFenceDigest(db, new Set(["run_results"]), before);
  assert.equal(after.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(db))));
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
  const { digest } = advanceRestoreFenceDigest(source, new Set());
  assert.equal(rows.get("run_checkpoints"), count);
  assert.equal(rows.get("commands"), 2);
  assert.equal(digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(db))));
});

function retainWrites(db: DatabaseSync) {
  const intent = WRITE_INTENT_ATTEMPTING, attempt = WRITE_ATTEMPT;
  db.prepare("INSERT INTO write_intents VALUES (?,?,?,?,?)").run(
    intent.writeIntentId, intent.status, intent.generation, intent.runId, JSON.stringify(intent));
  db.prepare("INSERT INTO write_attempts VALUES (?,?,?,?,?)").run(
    attempt.writeAttemptId, attempt.writeIntentId, attempt.generation, attempt.runId, JSON.stringify(attempt));
}

it("reads only the runs again for a second save that changes one run", () => {
  using db = authority();
  retainEvidence(db);
  retainWrites(db);
  const insert = db.prepare("INSERT INTO runs VALUES (?,'queued',?)");
  for (const id of ["one", "two", "three"]) insert.run(id, JSON.stringify({ lifecycle: { state: "queued" } }));
  const { rows, source } = countedRows(db);
  const first = advanceRestoreFenceDigest(source, new Set());
  for (const table of ["write_intents", "write_attempts", "timeline_events", "runs"]) assert.ok(rows.has(table), table);
  db.prepare("UPDATE runs SET state='parked-write', lifecycle_json=? WHERE id='two'")
    .run(JSON.stringify({ lifecycle: { state: "parked-write", writeIntentId: UUID_5 } }));
  rows.clear();
  const second = advanceRestoreFenceDigest(source, new Set(["runs"]), first);
  assert.deepEqual(Object.fromEntries(rows), { runs: 6, deleted_runs: 1 });
  assert.notEqual(second.digest, first.digest);
  assert.equal(second.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(db))));
});

it("reads an unchanged large table once for a second save and follows it across the in-memory budget", () => {
  using db = authority();
  retainEvidence(db);
  db.prepare("INSERT INTO runs VALUES ('run','queued',?)").run(JSON.stringify({ lifecycle: { state: "queued" } }));
  const insert = db.prepare("INSERT INTO run_checkpoints VALUES (?,?)");
  const fill = (from: number) => {
    for (let row = from; row < 6; row++) insert.run(`checkpoint-${row}`, "x".repeat(1024 * 1024));
  };
  const { rows, source } = countedRows(db);
  let prior: ReturnType<typeof advanceRestoreFenceDigest> | undefined;
  const save = (changed: readonly string[], checkpointReads: number | undefined) => {
    rows.clear();
    prior = advanceRestoreFenceDigest(source, new Set(changed), prior);
    assert.equal(rows.get("run_checkpoints"), checkpointReads);
    assert.equal(prior.digest, sha256Hex(canonicalJsonStringify(readRestoreWriteFences(db))));
  };
  const changeRun = (state: string) => {
    db.prepare("UPDATE runs SET state=?, lifecycle_json=?").run(state, JSON.stringify({ lifecycle: { state } }));
  };
  fill(0);
  save([], 6);
  changeRun("running");
  save(["runs"], 6);
  db.exec("DELETE FROM run_checkpoints WHERE id>='checkpoint-3'");
  save(["run_checkpoints"], 3);
  changeRun("queued");
  save(["runs"], undefined);
  fill(3);
  save(["run_checkpoints"], 6);
});

it("follows a change in every table that decides what the digest protects", () => {
  using db = authority();
  holdLease(db);
  let prior = advanceRestoreFenceDigest(db, new Set());
  const follow = (table: string, change: () => void) => {
    change();
    const next = advanceRestoreFenceDigest(db, new Set([table]), prior);
    using proof = capture(db);
    assert.equal(next.digest, proof.digest, table);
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

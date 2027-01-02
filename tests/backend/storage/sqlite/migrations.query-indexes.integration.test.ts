import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "vitest";
import { z } from "zod";
import { applyAuthorityMigrationsAfter } from "../../../../src/backend/storage/sqlite/authority-upgrades.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { verifyBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { insertNativeCommand } from "../../../../src/backend/storage/sqlite/command-record-row.js";
import { adoptPredecessorLogs } from "../../../../src/backend/storage/sqlite/log-database-maintenance.js";
import {
  CURRENT_AUTHORITY_SCHEMA_VERSION, LOG_DATABASE_CUTOVER_ID, QUERY_INDEXES, QUERY_INDEX_MIGRATION, QUERY_INDEX_SCHEMA_VERSION,
  SCHEMA_37_QUERY_INDEXES, SQLITE_MIGRATIONS, auditMigrationTableCoverage, migrationTableNames,
} from "../../../../src/backend/storage/sqlite/migrations.js";
import { restoreSchema36QueryIndexes } from "../../../support/fixtures/storage/historical-run-schema.js";
import { commandFixture } from "../../../support/helpers/backend/command-kernel-plans.js";
import { storageRecoveryFixture, storageTree } from "../../../support/helpers/integration/storage-recovery-fixture.js";

const AT = "2026-11-17T00:00:00.000Z";
const REPLAY = "SELECT * FROM run_checkpoints WHERE workflow = ? AND item_id = ? ORDER BY attempt, claim_generation, node_id";
const ObjectSchema = z.object({ type: z.string(), name: z.string(), tbl_name: z.string(), sql: z.string().nullable() });
const schemaObjects = (database: DatabaseSync) => z.array(ObjectSchema)
  .parse(database.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all());
const indexNames = (database: DatabaseSync) => schemaObjects(database).filter(object => object.type === "index").map(object => object.name);
const rows = (database: DatabaseSync) => migrationTableNames(36).map(table => ({ table, rows: database.prepare(`SELECT * FROM ${table}`).all() }));
const plan = (database: DatabaseSync, sql: string) => database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()
  .map(row => z.object({ detail: z.string() }).parse(row).detail).join("\n");

function schema36(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys=ON");
  for (const migration of SQLITE_MIGRATIONS.filter(value => value.version <= 36)) for (const statement of migration.statements) database.exec(statement);
  database.prepare(`INSERT INTO commands(id,family,actor_id,parent_id,target_id,request_digest,request_json,state,outcome_json,created_at,updated_at)
    VALUES('command','run-lifecycle','operator',NULL,'run','digest',?,'admitted',NULL,?,?)`)
    .run(JSON.stringify({ kind: "run-lifecycle", operation: "delegation-invocation", request: { runId: "run" } }), AT, AT);
  return database;
}

function applyQueryIndexMigration(database: DatabaseSync): void {
  database.exec("BEGIN");
  for (const statement of QUERY_INDEX_MIGRATION.statements) database.exec(statement);
  database.exec("COMMIT");
}

describe("query index migration 37", () => {
  it("is schema version 37 and changes no table", () => {
    assert.equal(QUERY_INDEX_SCHEMA_VERSION, 37);
    assert.equal(SQLITE_MIGRATIONS.at(-1)?.version, CURRENT_AUTHORITY_SCHEMA_VERSION);
    assert.deepEqual(migrationTableNames(37), migrationTableNames(36));
    assert.deepEqual(auditMigrationTableCoverage(), []);
  });

  it("drops the checkpoint replay index, adds each query index and keeps every row and other schema object", () => {
    const database = schema36();
    try {
      database.exec("DELETE FROM authority_changes");
      const prior = schemaObjects(database), stored = rows(database);
      assert.ok(prior.some(object => object.name === "checkpoints_replay_idx"));
      applyQueryIndexMigration(database);
      const after = schemaObjects(database);
      assert.deepEqual(after.filter(object => !(object.name in SCHEMA_37_QUERY_INDEXES)),
        prior.filter(object => object.name !== "checkpoints_replay_idx"));
      assert.deepEqual(after.filter(object => object.name in SCHEMA_37_QUERY_INDEXES).map(object => [object.name, object.sql]).sort(),
        Object.entries(SCHEMA_37_QUERY_INDEXES).map(([name, index]) => [name, `CREATE INDEX ${name} ON ${index.on}`]).sort());
      assert.deepEqual(rows(database), stored);
      assert.deepEqual(database.prepare("SELECT * FROM authority_changes").all(), []);
      assert.deepEqual(database.prepare("PRAGMA integrity_check").all().map(row => ({ ...row })), [{ integrity_check: "ok" }]);
    } finally { database.close(); }
  });

  it("replays checkpoints through the table's unique key and finds a run's commands through the new index", () => {
    const database = schema36();
    try {
      assert.match(plan(database, REPLAY), /USING INDEX checkpoints_replay_idx/u);
      applyQueryIndexMigration(database);
      assert.match(plan(database, REPLAY), /SEARCH run_checkpoints USING INDEX sqlite_autoindex_run_checkpoints_\d \(workflow=\? AND item_id=\?\)/u);
      const invocations = `SELECT id FROM commands WHERE family='run-lifecycle' AND json_extract(request_json,'$.operation')='delegation-invocation'
        AND json_extract(request_json,'$.request.runId')=? ORDER BY id`;
      assert.match(plan(database, invocations), /SEARCH commands USING INDEX commands_request_run_idx/u);
      assert.deepEqual(database.prepare(invocations).all("run").map(row => ({ ...row })), [{ id: "command" }]);
    } finally { database.close(); }
  });

  it("upgrades a schema-36 store through the store upgrade", async () => {
    const f = await storageRecoveryFixture(7);
    try {
      const database = new DatabaseSync(f.path);
      try {
        database.exec("PRAGMA foreign_keys=ON");
        for (const statement of SQLITE_MIGRATIONS
          .filter(migration => migration.version > 7)
          .flatMap(migration => migration.statements)) {
          database.exec(statement);
        }
        database.prepare("UPDATE database_states SET schema_version=?").run(CURRENT_AUTHORITY_SCHEMA_VERSION);
        database.exec(`PRAGMA user_version=${String(CURRENT_AUTHORITY_SCHEMA_VERSION)}`);
        restoreSchema36QueryIndexes(database);
        assert.equal(inspectNativeAuthority(database, 36).schemaVersion, 36);
        assert.ok(indexNames(database).includes("checkpoints_replay_idx"));
      } finally { database.close(); }
      assert.equal((await f.run()).state, "upgraded");
      const upgraded = new DatabaseSync(f.path, { readOnly: true });
      try {
        assert.equal(upgraded.prepare("PRAGMA user_version").get()?.user_version, CURRENT_AUTHORITY_SCHEMA_VERSION);
        assert.equal(inspectNativeAuthority(upgraded).schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
        const names = indexNames(upgraded);
        assert.equal(names.includes("checkpoints_replay_idx"), false);
        assert.deepEqual(Object.keys(QUERY_INDEXES).filter(name => !names.includes(name)), []);
      } finally { upgraded.close(); }
    } finally { await f.dispose(); }
  });
});

it("upgrades schema 65 to the fresh save decision index without changing command evidence", () => {
  using prior = schema36();
  using fresh = new DatabaseSync(":memory:");
  for (const migration of SQLITE_MIGRATIONS) {
    for (const sql of migration.statements) {
      fresh.exec(sql);
      if (migration.version > 36 && migration.version <= 65) prior.exec(sql);
    }
  }
  const index = "commands_target_write_attempt_idx";
  assert.deepEqual(SQLITE_MIGRATIONS.find(migration => migration.version === 66)?.statements,
    [`CREATE INDEX ${index} ON ${QUERY_INDEXES[index].on}`]);
  assert.equal(indexNames(prior).includes(index), false);
  const evidence = () => prior.prepare("SELECT rowid,* FROM commands ORDER BY rowid").all();
  const before = evidence();
  assert.equal(before.length, 1);
  applyAuthorityMigrationsAfter(prior, 65, { now: AT, captureFile: () => { throw new Error("unexpected capture"); } });
  assert.ok(indexNames(prior).includes(index));
  assert.deepEqual(schemaObjects(prior), schemaObjects(fresh));
  assert.deepEqual(evidence(), before);
});

it("backs up schema 65 and preserves save decision evidence across two offline upgrades", async () => {
  const f = await storageRecoveryFixture(7);
  try {
    const index = "commands_target_write_attempt_idx";
    const evidence = (database: DatabaseSync) => database.prepare("SELECT rowid,* FROM commands ORDER BY rowid").all();
    using fresh = new DatabaseSync(":memory:");
    const seed = () => {
      using database = new DatabaseSync(f.path);
      database.exec("PRAGMA foreign_keys=ON");
      for (const migration of SQLITE_MIGRATIONS) {
        for (const sql of migration.statements) {
          fresh.exec(sql);
          if (migration.version <= 7 || migration.version > 65) continue;
          database.exec(sql);
          if (sql === `SELECT '${LOG_DATABASE_CUTOVER_ID}'`) adoptPredecessorLogs(database, f.root);
        }
      }
      database.exec("UPDATE database_states SET schema_version=65");
      database.exec("PRAGMA user_version=65");
      assert.equal(insertNativeCommand(database, commandFixture("run", "resolve-write-absent")), 1);
      assert.equal(inspectNativeAuthority(database, 65).schemaVersion, 65);
      assert.equal(indexNames(database).includes(index), false);
      return { schema: schemaObjects(database), commands: evidence(database) };
    };
    const before = seed();
    assert.equal(before.commands.length, 1);
    const upgrade = await f.run();
    assert.equal(upgrade.state, "upgraded");
    assert.equal(upgrade.fromSchemaVersion, 65);
    assert.equal(upgrade.toSchemaVersion, 66);
    const directory = join(f.root, "backups", "authority");
    const manifests = readdirSync(directory).filter(name => name.endsWith(".manifest.json"));
    assert.equal(manifests.length, 1);
    const backup = await verifyBackupManifestAtPath(f.admission, join(directory, manifests[0]));
    assert.equal(backup.manifest.schemaVersion, 65);
    {
      using prior = new DatabaseSync(backup.backupPath, { readOnly: true });
      assert.deepEqual(schemaObjects(prior), before.schema);
      assert.deepEqual(evidence(prior), before.commands);
    }
    const checkReopen = () => {
      using reopened = new DatabaseSync(f.path, { readOnly: true });
      assert.equal(inspectNativeAuthority(reopened).schemaVersion, 66);
      assert.deepEqual(schemaObjects(reopened), schemaObjects(fresh));
      assert.deepEqual(indexNames(reopened).filter(name => name === index), [index]);
      assert.deepEqual(evidence(reopened), before.commands);
    };
    checkReopen();
    const upgraded = readFileSync(f.path);
    const backups = storageTree(directory);
    assert.equal((await f.run()).state, "already-upgraded");
    assert.deepEqual(readFileSync(f.path), upgraded);
    assert.deepEqual(storageTree(directory), backups);
    checkReopen();
  } finally { await f.dispose(); }
});

import { createHash } from "node:crypto";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "vitest";
import { SQLITE_MIGRATIONS, CURRENT_AUTHORITY_SCHEMA_VERSION, migrationTableNames, auditMigrationTableCoverage, tableClassification, deriveAuthorityUpgradePlanDigest } from "../../../../src/backend/storage/sqlite/migrations.js";

describe("assistant model preference additive schema", () => {
  it("adds only the preference table at nine and preserves the complete eight-table schema and rows", () => {
    const database = new DatabaseSync(":memory:");
    try {
      database.exec("PRAGMA foreign_keys=ON");
      for (const migration of SQLITE_MIGRATIONS.filter(value => value.version <= 8)) for (const statement of migration.statements) database.exec(statement);
      const prior = database.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
      const tables = migrationTableNames(8);
      const rows = tables.map(table => ({ table, rows: database.prepare(`SELECT * FROM ${table}`).all() }));
      const ninth = SQLITE_MIGRATIONS.find(value => value.version === 9);
      assert.ok(ninth);
      for (const statement of ninth.statements) database.exec(statement);
      for (const value of prior) { assert.ok(typeof value.name === "string"); assert.deepEqual(database.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name=?").get(value.name), value); }
      assert.deepEqual(tables.map(table => ({ table, rows: database.prepare(`SELECT * FROM ${table}`).all() })), rows);
      assert.equal(SQLITE_MIGRATIONS.at(-1)?.version, CURRENT_AUTHORITY_SCHEMA_VERSION);
      assert.deepEqual(migrationTableNames(9).filter(table => !tables.includes(table)), ["assistant_model_preference"]);
      assert.equal(tableClassification("assistant_model_preference"), 'authority');
      assert.deepEqual(database.prepare("SELECT * FROM assistant_model_preference").all(), []);
      assert.deepEqual(auditMigrationTableCoverage(), []);
    } finally { database.close(); }
  });

  it('authenticates the immutable seven-to-eight plan independently of the current destination', () => {
    const fingerprint = '1111111111111111111111111111111111111111111111111111111111111111';
    const historical = '61f8506ea8223f57ea6e272847da8cf4eb384f9b1a0de118932f277eda9d71d6';
    assert.equal(deriveAuthorityUpgradePlanDigest(7, fingerprint, 8), historical);
    assert.notEqual(deriveAuthorityUpgradePlanDigest(7, fingerprint), historical);
    assert.equal(deriveAuthorityUpgradePlanDigest(8, fingerprint), deriveAuthorityUpgradePlanDigest(8, fingerprint, CURRENT_AUTHORITY_SCHEMA_VERSION));
    assert.equal(deriveAuthorityUpgradePlanDigest(7, fingerprint, CURRENT_AUTHORITY_SCHEMA_VERSION), deriveAuthorityUpgradePlanDigest(7, fingerprint));
    assert.notEqual(deriveAuthorityUpgradePlanDigest(7, fingerprint, 22), deriveAuthorityUpgradePlanDigest(7, fingerprint));
    assert.notEqual(deriveAuthorityUpgradePlanDigest(7, fingerprint, 18), deriveAuthorityUpgradePlanDigest(7, fingerprint));
  });

  it.each([[7, 8], [7, 9], [8, 9], [9, 10], [10, 11], [11, 12], [12, 13], [13, 14], [14, 15], [15, 16], [16, 17], [17, 18], [18, 19], [19, 20], [20, 21], [21, 22], [22, 23], [23, 24], [24, 25], [25, 26], [26, 27], [27, 28], [28, 29], [29, 30]] as const)("retains the exact historical %s-to-%s upgrade digest", (from, to) => {
    const fingerprint = "1".repeat(64);
    const statements = SQLITE_MIGRATIONS.filter(migration => migration.version > from && migration.version <= to).flatMap(migration => migration.statements);
    const expected = createHash("sha256").update(canonicalJsonStringify({ fromSchemaVersion: from, toSchemaVersion: to, sourceContentFingerprint: fingerprint, statements })).digest("hex");
    assert.equal(deriveAuthorityUpgradePlanDigest(from, fingerprint, to), expected);
    assert.notEqual(deriveAuthorityUpgradePlanDigest(from, fingerprint), expected);
  });

  it.each([[7, 7], [7, CURRENT_AUTHORITY_SCHEMA_VERSION + 1], [8, 8], [6, 8], [7, '8'], [7, null], [7, Number.NaN]])(
    'refuses an unsupported historical plan target %s to %s', (from, to) => {
      assert.throws(() => { Reflect.apply(deriveAuthorityUpgradePlanDigest, undefined, [from, '1111111111111111111111111111111111111111111111111111111111111111', to]); },
        { message: 'authority-upgrade-plan-target-unsupported' });
    },
  );

});

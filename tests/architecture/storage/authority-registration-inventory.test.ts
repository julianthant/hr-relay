import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { expectedNativeSchema } from "../../../src/backend/storage/sqlite/authority-inspection.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, RETIRED_STATE_LOG_TABLES, SQLITE_MIGRATIONS, migrationTableNames } from "../../../src/backend/storage/sqlite/migrations.js";
import { AUTHORITY_RECORD_SCHEMA_REGISTRY } from "../../../src/backend/storage/sqlite/storage-records.js";
import { execMigrationStatement } from "../../../src/backend/storage/sqlite/worker-custody-migration.js";
import { AUTHORITY_DERIVED_TABLES, AuthorityTableNameSchema, RETIRED_WORKBOOK_TABLES } from "../../../src/models/config/authority.js";
import { CURRENT_AUTHORITY_TABLES, UNCOMPOSED_AUTHORITY_TABLES } from "../../support/fixtures/storage/authority-table-inventory.js";
import { rawEight } from "../../support/helpers/storage/ready-bound-upgrade.js";

const CLOCK_REFERENCE = "docs/reference/clock-config-secrets.md";
const CODEBASE_MAP = "docs/reference/codebase-structure.md";
const FIXTURE_INVENTORY = "tests/support/fixtures/storage/authority-table-inventory.ts";
const UPGRADE_HELPER = "tests/support/helpers/storage/ready-bound-upgrade.ts#rawEight";
const NATIVE_CUSTODY = "tests/backend/storage/maintenance/upgrade.ready-bound.custody.integration.test.ts";
const ACCOUNTING_TEST = "tests/models/config/authority.integration.test.ts";
const SCHEMA = "AuthorityTableNameSchema";
const MIGRATION_NAMES = "migrationTableNames";
const CHANGE_LOG = "change-log trigger coverage";
const RECORD_SCHEMAS = "AUTHORITY_RECORD_SCHEMA_REGISTRY";
const registrationNames = [
  SCHEMA, MIGRATION_NAMES, CHANGE_LOG, RECORD_SCHEMAS, CLOCK_REFERENCE, CODEBASE_MAP, FIXTURE_INVENTORY,
  UPGRADE_HELPER, `${NATIVE_CUSTODY} (schema 25)`, `${NATIVE_CUSTODY} (schema 28)`, ACCOUNTING_TEST,
] as const;
type RegistrationName = typeof registrationNames[number];
type Registrations = Record<RegistrationName, readonly string[]>;

const schemaRows = z.array(z.strictObject({ type: z.string(), name: z.string(), table: z.string(), sql: z.string() }));
const derivedTables = new Set<string>(AUTHORITY_DERIVED_TABLES);
const retiredTables = new Set<string>([...RETIRED_STATE_LOG_TABLES, ...RETIRED_WORKBOOK_TABLES]);
const captureOperations = ["insert", "update", "delete"];
const previouslyMissed = "workbook_run_versions";

function documentationTables(): Pick<Registrations, typeof CLOCK_REFERENCE | typeof CODEBASE_MAP> {
  const section = readFileSync(CLOCK_REFERENCE, "utf8").match(/^### Authority table inventory\n([\s\S]*?)(?=^### |$(?![\s\S]))/mu)?.[1] ?? "";
  const tables = Array.from(section.matchAll(/^- `([a-z_][a-z_0-9]*)`$/gmu), match => match[1]);
  const linksToInventory = readFileSync(CODEBASE_MAP, "utf8").includes("](clock-config-secrets.md#authority-table-inventory)");
  return { [CLOCK_REFERENCE]: tables, [CODEBASE_MAP]: linksToInventory ? tables : [] };
}

function accountingTables(): string[] {
  const mutationFiles = [
    ACCOUNTING_TEST,
    "tests/support/helpers/backend/authority-accounting-mutations.ts",
    "tests/support/helpers/backend/authority-accounting-assistant.ts",
  ];
  const mutations = mutationFiles.flatMap(path =>
    Array.from(readFileSync(path, "utf8").matchAll(/^\s*(?:\{\s*)?table: "([a-z_][a-z_0-9]*)",/gmu), match => match[1]));
  return ["database_states", "database_upgrades", ...UNCOMPOSED_AUTHORITY_TABLES, ...mutations];
}

function replayUpgradeFixture(path: string, version: number): string[] {
  const database = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  try {
    for (const migration of SQLITE_MIGRATIONS) {
      if (migration.version > version) break;
      for (const statement of migration.statements) execMigrationStatement(database, statement);
    }
  } finally {
    database.close();
  }
  return Object.keys(rawEight(path, version));
}

function nativeUpgradeAdditions(source: string, version: 25 | 28): string[] {
  const upgrade = source.split(/^it\(/mu).find(test => test.includes(`const before = rawEight(f.path, ${String(version)});`));
  const additions = upgrade?.match(/assert\.deepEqual\(Object\.keys\(after\)\.sort\(\), \[\.\.\.Object\.keys\(before\)\.filter\(table => !retiredAuthorityTables\.has\(table\)\),([\s\S]*?)\]\.sort\(\)\);/u)?.[1];
  assert.ok(additions !== undefined, `${NATIVE_CUSTODY} (schema ${String(version)}): could not parse the table list in the native upgrade assertion`);
  return Array.from(additions.matchAll(/"([a-z_][a-z_0-9]*)"/gu), match => match[1]);
}

function upgradeRegistrations(): Pick<Registrations, typeof UPGRADE_HELPER | `${typeof NATIVE_CUSTODY} (schema ${25 | 28})`> {
  const root = mkdtempSync(join(tmpdir(), "relay-authority-registrations-"));
  try {
    const source = readFileSync(NATIVE_CUSTODY, "utf8");
    return {
      [UPGRADE_HELPER]: replayUpgradeFixture(join(root, "current.db"), CURRENT_AUTHORITY_SCHEMA_VERSION),
      [`${NATIVE_CUSTODY} (schema 25)`]: [
        ...replayUpgradeFixture(join(root, "schema-25.db"), 25).filter(table => !retiredTables.has(table)), ...nativeUpgradeAdditions(source, 25),
      ],
      [`${NATIVE_CUSTODY} (schema 28)`]: [
        ...replayUpgradeFixture(join(root, "schema-28.db"), 28).filter(table => !retiredTables.has(table)), ...nativeUpgradeAdditions(source, 28),
      ],
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function assertRegistrations(expected: readonly string[], registrations: Registrations): void {
  const missing = registrationNames.flatMap(name => {
    const registered = new Set(registrations[name]);
    return expected.filter(table => !registered.has(table)).map(table => `${name} is missing ${table}`);
  });
  if (missing.length > 0) assert.fail(`Authority table registrations:\n${missing.join("\n")}`);
}

let authorityTables: readonly string[];
let registrations: Registrations;

beforeAll(() => {
  const replay = schemaRows.parse(JSON.parse(expectedNativeSchema(CURRENT_AUTHORITY_SCHEMA_VERSION, false)));
  authorityTables = replay.filter(row => row.type === "table" && !derivedTables.has(row.name)).map(row => row.name);
  const capture = new Set(replay.filter(row => row.type === "trigger" && row.sql.includes("INSERT INTO authority_changes(")).map(row => row.name));
  const captured = authorityTables.filter(table =>
    captureOperations.every(operation => capture.has(`${table}_change_${operation}`)));
  registrations = {
    [SCHEMA]: AuthorityTableNameSchema.options,
    [MIGRATION_NAMES]: migrationTableNames(CURRENT_AUTHORITY_SCHEMA_VERSION),
    [CHANGE_LOG]: ["database_states", ...captured],
    [RECORD_SCHEMAS]: ["database_states", ...Object.keys(AUTHORITY_RECORD_SCHEMA_REGISTRY)],
    [FIXTURE_INVENTORY]: CURRENT_AUTHORITY_TABLES,
    [ACCOUNTING_TEST]: accountingTables(),
    ...documentationTables(),
    ...upgradeRegistrations(),
  };
});

describe("authority table registration inventory", () => {
  it("names the native assertion and schema version when it cannot read the table list", () => {
    const source = "it(\nconst before = rawEight(f.path, 25);\nassert.deepEqual(Object.keys(after), expectedTables);";
    expect(() => nativeUpgradeAdditions(source, 25))
      .toThrow(`${NATIVE_CUSTODY} (schema 25): could not parse the table list in the native upgrade assertion`);
  });

  it("registers each table from the current migration replay at every required site", () => {
    assert.ok(authorityTables.includes(previouslyMissed));
    assertRegistrations(authorityTables, registrations);
  });

  it.each(registrationNames)("names a table removed from %s", name => {
    const changed = { ...registrations, [name]: registrations[name].filter(table => table !== previouslyMissed) };
    expect(() => assertRegistrations(authorityTables, changed)).toThrow(`${name} is missing ${previouslyMissed}`);
  });

  it("reports separate registration gaps in a single failure", () => {
    const changed = {
      ...registrations,
      [SCHEMA]: registrations[SCHEMA].filter(table => table !== previouslyMissed),
      [RECORD_SCHEMAS]: registrations[RECORD_SCHEMAS].filter(table => table !== previouslyMissed),
    };
    expect(() => assertRegistrations(authorityTables, changed))
      .toThrow(`${SCHEMA} is missing ${previouslyMissed}\n${RECORD_SCHEMAS} is missing ${previouslyMissed}`);
  });
});

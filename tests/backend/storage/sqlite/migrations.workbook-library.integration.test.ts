import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { upgradeProfileAtStartup, upgradeReadyProfileStorage } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { prepareUnenrolledPredecessor, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { hostFacts, readyBoundEight } from "../../../support/helpers/storage/ready-bound-upgrade.js";

const statementDigests = [
  [4, "d83274b7e3a6aefc255c9d0a9079a23988bade9515df30a68b0cdce231b6de6f"],
  [13, "7fe698882754eecc4ea671a0889a082a41906eecccb559ebd533d9db78378c77"],
  [18, "773a8351dac97bae57fceae310fd5eb7fa239b3912f4886c7db4e10e772fb449"],
  [30, "d1825c3f0691629f0bf4012bb101b7d4c2d8ef3ccd63443437361d5caa961078"],
  [36, "6ef8e4fadb0b4b8b20760b40734a91ba97e7380d33d40632ee55a2d643d4f4ba"],
  [38, "ee90b10ef3e7b656babf1edf90284de6a7739bd9bf2cd3f6122f8f41d871f017"],
  [48, "4c16f49aeab05d455513220f18b31ddef8ad5446490269293b2f199cdf7d5dba"],
] as const;

it("preserves the ordered workbook migration SQL and conversion IDs", () => {
  const workbookMigrations = SQLITE_MIGRATIONS.filter(({ version }) => statementDigests.some(([pinned]) => version === pinned));
  assert.deepEqual(workbookMigrations.flatMap(({ version, statements }) => statements
    .filter(statement => statement.startsWith("SELECT 'workbook-")).map(statement => [version, statement])), [
    [38, "SELECT 'workbook-payload-forward-conversion:v1'"],
    [48, "SELECT 'workbook-version-names:v1'"],
  ]);
  assert.deepEqual(workbookMigrations.map(({ version, statements }) => [
    version,
    sha256Hex(JSON.stringify(statements.filter(statement =>
      (/\bworkbook_/u.test(statement) && !statement.includes("workbook_reference_upgrade_guard")) || statement.startsWith("SELECT 'workbook-")))),
  ]), statementDigests);
});

it("keeps the published schema-59 migration SQL byte-identical", () => {
  const published = SQLITE_MIGRATIONS.find(({ version }) => version === 59);
  assert.ok(published);
  assert.equal(sha256Hex(JSON.stringify(published.statements)), "8bef506095c470d4e2a9a648ecb59f196ef17cb59d9ac5c960be48184635d0da");
});

function assertWorkbookSchema(path: string): void {
  using database = new DatabaseSync(path, { readOnly: true });
  const names = (type: "table" | "trigger") => database.prepare(
    "SELECT name FROM sqlite_master WHERE type=? AND tbl_name GLOB 'workbook_*' ORDER BY name",
  ).all(type).map(row => row.name);
  const tables = [
    "workbook_creations", "workbook_library", "workbook_library_actions",
    "workbook_library_state", "workbook_operations", "workbook_payloads", "workbook_run_versions", "workbook_types",
  ];
  const operations = ["delete", "insert", "update"];
  assert.deepEqual(names("table"), tables);
  assert.deepEqual(names("trigger"), [
    ...tables.flatMap(table => operations.map(operation => `${table}_change_${operation}`)),
    ...operations.map(operation => `workbook_operations_run_references_${operation}`),
    "workbook_creations_immutable", "workbook_creations_no_replace", "workbook_creations_retained",
    "workbook_library_actions_delete", "workbook_library_actions_update",
    "workbook_operations_immutable", "workbook_operations_retained", "workbook_payloads_immutable", "workbook_payloads_retained",
    "workbook_run_versions_immutable", "workbook_run_versions_no_replace", "workbook_run_versions_retained",
  ].sort());
}

it("creates the workbook tables and triggers when initializing an empty profile", async () => {
  const profile = await createBoundProfileFixture({ pending: "storage" });
  try {
    AuthorityDatabase.stopped.initializeProfile(profile.admission, systemClock);
    assertWorkbookSchema(profile.path);
  } finally { await profile.close(); }
});

it.each([59, 60])("opens a stopped schema-%i profile with the original workbook layout", async version => {
  const profile = await createBoundProfileFixture();
  try {
    {
      using predecessor = new DatabaseSync(profile.path);
      predecessor.exec(`BEGIN EXCLUSIVE;
        DROP TRIGGER workbook_payloads_retained;
        DROP TABLE workbook_run_versions;
        CREATE TRIGGER workbook_payloads_retained BEFORE DELETE ON workbook_payloads
          WHEN EXISTS(SELECT 1 FROM workbook_library WHERE json_extract(payload_json,'$.workbookDigest')=OLD.digest)
            OR EXISTS(SELECT 1 FROM workbook_creations WHERE json_extract(payload_json,'$.workbookDigest')=OLD.digest)
          BEGIN SELECT RAISE(ABORT,'workbook-payload-referenced'); END;
        UPDATE database_states SET schema_version=${version};
        PRAGMA user_version=${version};
        COMMIT`);
    }
    prepareUnenrolledPredecessor(profile.machine, profile.admission.profileBinding.profileId);
    const upgrade = await upgradeProfileAtStartup(profileBrowserClosure, profile.machine,
      profile.admission.profileBinding.profileId, hostFacts, systemClock);
    assert.deepEqual(upgrade, { state: "upgraded", fromSchemaVersion: version, toSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION, credentials: "unchanged" });
    assertWorkbookSchema(profile.path);
    using database = new DatabaseSync(profile.path, { readOnly: true });
    assert.deepEqual(database.prepare("SELECT id FROM workbook_run_versions").all(), []);
  } finally { await profile.close(); }
});

it.each([59, 60])("refuses schema %i with an early workbook run-versions table", async version => {
  const profile = await createBoundProfileFixture();
  try {
    {
      using predecessor = new DatabaseSync(profile.path);
      predecessor.exec(`UPDATE database_states SET schema_version=${version}; PRAGMA user_version=${version}`);
    }
    await assert.rejects(upgradeProfileAtStartup(profileBrowserClosure, profile.machine,
      profile.admission.profileBinding.profileId, hostFacts, systemClock), /authority-native-schema-shape-mismatch/u);
    using database = new DatabaseSync(profile.path, { readOnly: true });
    assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, version);
    assertWorkbookSchema(profile.path);
  } finally { await profile.close(); }
});

it("opens an upgraded pre-master workbook with current content and creation evidence", async () => {
  const profile = await readyBoundEight("idle", 12);
  const at = "2026-01-01T00:00:00.000Z";
  const record = { libraryId: "migration-workbook", version: 1, createdAt: at, savedAt: at,
    workbook: { libraryId: "migration-workbook", name: "Before.xlsx", themes: [], hasFormulas: false,
      sheets: [{ id: "sheet", name: "People", width: 1, hidden: [], rows: [{ id: "row", cells: [{ value: "original" }] }] }] } };
  try {
    {
      using predecessor = new DatabaseSync(profile.path);
      const args = [record.libraryId, record.version, at, at, JSON.stringify(record)] as const;
      predecessor.prepare("INSERT INTO workbook_library(id,version,created_at,saved_at,payload_json) VALUES(?,?,?,?,?)").run(...args);
      predecessor.prepare("INSERT INTO workbook_library_history(workbook_id,version,created_at,saved_at,payload_json) VALUES(?,?,?,?,?)").run(...args);
    }
    prepareUnenrolledPredecessor(profile.machine, profile.claim);
    const upgrade = await upgradeReadyProfileStorage(profileBrowserClosure, profile.machine, profile.claim, { plan: false, hostFacts }, systemClock);
    assert.deepEqual(upgrade, { state: "upgraded", fromSchemaVersion: 12, toSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION, credentials: "unchanged" });
    assertWorkbookSchema(profile.path);

    const admission = profile.machine.profiles.admitProfile(profile.claim);
    try {
      using database = AuthorityDatabase.open(admission, { path: profile.path, busyTimeoutMs: 250, migrationOwner: "workbook-migration-test" }, systemClock,
        undefined, undefined, undefined, createCredentialStore({ admission, stateRoot: profile.stateRoot }));
      const workbooks = database.authority.workbooks;
      assert.deepEqual(workbooks.read(record.libraryId), record);
      assert.deepEqual(workbooks.creation(record.libraryId), record);
    } finally { admission.release(); }

    using raw = new DatabaseSync(profile.path, { readOnly: true });
    assert.equal(raw.prepare("SELECT COUNT(*) AS count FROM workbook_payloads").get()?.count, 1);
    assert.equal(raw.prepare("SELECT json_extract(payload_json,'$.workbookDigest') AS digest FROM workbook_library").get()?.digest,
      raw.prepare("SELECT digest FROM workbook_payloads").get()?.digest);
  } finally { await profile.close(); }
});

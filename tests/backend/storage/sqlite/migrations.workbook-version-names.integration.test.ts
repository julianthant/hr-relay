import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { migrateWorkbookVersionNames } from "../../../../src/backend/storage/sqlite/workbook-migrations.js";
import { payloadJson } from "../../../../src/backend/storage/sqlite/workbook-storage-shared.js";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { validateWorkbookLibrary } from "../../../../src/backend/storage/sqlite/workbook-library-repository.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";

it("assigns the first free suffix to existing duplicate names while retaining snapshots and action receipts", () => {
  using database = new DatabaseSync(":memory:");
  const predecessorVersion = 47;
  for (const migration of SQLITE_MIGRATIONS.filter(migration => migration.version <= predecessorVersion)) {
    for (const statement of migration.statements) database.exec(statement);
  }
  const libraryId = "roster", at = IsoInstantSchema.parse("2026-11-02T00:00:00.000Z");
  const workbook = { libraryId, name: "Roster.xlsx", themes: [], hasFormulas: false,
    sheets: [{ id: "people", name: "People", hidden: [], width: 1, rows: [{ id: "header", cells: [{ value: "EID" }] }] }] };
  const record = { libraryId, version: 1, createdAt: at, savedAt: at, workbook };
  const payload = payloadJson(database, record);
  database.prepare("INSERT INTO workbook_library(id,version,created_at,saved_at,payload_json) VALUES (?,1,?,?,?)").run(libraryId, at, at, payload);
  database.prepare("INSERT INTO workbook_creations VALUES (?,?)").run(libraryId, payload);
  const snapshotContent = { id: "snapshot", libraryId, workbook };
  const snapshot = payloadJson(database, snapshotContent);
  database.prepare("INSERT INTO workbook_library_snapshots VALUES (?,?,?)").run("snapshot", libraryId, snapshot);
  const versions = ["Original", "Reviewed", "Reviewed", "Reviewed (2)"].map((name, index) => ({
    id: String(index), snapshotId: "snapshot", name, version: 1, savedAt: at, source: "operator",
  }));
  const state = { libraryId, revision: 4, selectedVersionId: "2", pinned: false, tags: [], removed: false, origin: { kind: "local" }, versions };
  database.prepare("INSERT INTO workbook_library_state(id,payload_json) VALUES (?,?)").run(libraryId, JSON.stringify(state));
  const action = { operationId: "second", expectedRevision: 3, expectedVersion: 1,
    change: { kind: "rename-version", versionId: "2", name: "Before migration" } };
  const receipt = canonicalJsonStringify({ libraryId, action, at, result: { ...state,
    versions: versions.map(version => version.id === "2" ? { ...version, name: "Before migration" } : version) } });
  database.prepare("INSERT INTO workbook_library_actions VALUES (?,?,?,?,?)")
    .run(JSON.stringify([libraryId, action.operationId]), libraryId, action.operationId, sha256Hex(canonicalJsonStringify(action)), receipt);

  migrateWorkbookVersionNames(database);

  const names = database.prepare(`SELECT json_extract(versions.value,'$.name') AS name FROM workbook_library_state,json_each(payload_json,'$.versions') versions`)
    .all().map(row => row.name);
  expect(names).toEqual(["Original", "Reviewed", "Reviewed (3)", "Reviewed (2)"]);
  expect(database.prepare("SELECT payload_json FROM workbook_library_snapshots").get()?.payload_json).toBe(snapshot);
  expect(database.prepare("SELECT payload_json FROM workbook_library_actions").get()?.payload_json).toBe(receipt);
  expect(validateWorkbookLibrary(database, { version: 48 })).toBeGreaterThan(0);
});

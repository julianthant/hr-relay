import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { migrateWorkbookVersionNames } from "../../../../src/backend/storage/sqlite/workbook-migrations.js";
import { payloadJson } from "../../../../src/backend/storage/sqlite/workbook-storage-shared.js";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { validateWorkbookLibrary } from "../../../../src/backend/storage/sqlite/workbook-library-repository.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";

it("assigns the first free suffix to existing duplicate names while retaining snapshots", () => {
  using database = new DatabaseSync(":memory:");
  const predecessorVersion = 47;
  for (const migration of SQLITE_MIGRATIONS.filter(migration => migration.version <= predecessorVersion)) {
    for (const statement of migration.statements) database.exec(statement);
  }
  const libraryId = "roster", at = IsoInstantSchema.parse("2026-11-02T00:00:00.000Z");
  const workbook = { libraryId, name: "Roster.xlsx", themes: [], hasFormulas: false,
    sheets: [{ id: "people", name: "People", hidden: [], width: 1, rows: [{ id: "header", cells: [{ value: "EID" }] }] }] };
  const payload = payloadJson(database, { libraryId, version: 1, createdAt: at, savedAt: at, workbook });
  database.prepare("INSERT INTO workbook_library(id,version,created_at,saved_at,payload_json) VALUES (?,1,?,?,?)").run(libraryId, at, at, payload);
  database.prepare("INSERT INTO workbook_creations VALUES (?,?)").run(libraryId, payload);
  const snapshot = payloadJson(database, { id: "snapshot", libraryId, workbook });
  database.prepare("INSERT INTO workbook_library_snapshots VALUES (?,?,?)").run("snapshot", libraryId, snapshot);
  const versions = ["Original", "Reviewed", "Reviewed", "Reviewed (2)"].map((name, index) => ({
    id: String(index), snapshotId: "snapshot", name, version: 1, savedAt: at, source: "operator",
  }));
  database.prepare("INSERT INTO workbook_library_state(id,payload_json) VALUES (?,?)").run(libraryId, JSON.stringify({
    libraryId, revision: 4, selectedVersionId: "2", pinned: false, tags: [], removed: false, origin: { kind: "local" }, versions,
  }));

  migrateWorkbookVersionNames(database);

  const names = database.prepare(`SELECT json_extract(versions.value,'$.name') AS name FROM workbook_library_state,json_each(payload_json,'$.versions') versions`)
    .all().map(row => row.name);
  expect(names).toEqual(["Original", "Reviewed", "Reviewed (3)", "Reviewed (2)"]);
  expect(database.prepare("SELECT payload_json FROM workbook_library_snapshots").get()?.payload_json).toBe(snapshot);
  expect(validateWorkbookLibrary(database, { version: 48 })).toBeGreaterThan(0);
});

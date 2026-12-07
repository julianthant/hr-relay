import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { ARCHIVE_UPGRADES } from "../../../../src/backend/storage/sqlite/isolated-history-store.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";

it("has an archive upgrade step for every schema from the oldest archive to the current one", () => {
  const oldest = 39; // The first schema an imported-history archive was written at.
  const expected = Array.from({ length: CURRENT_AUTHORITY_SCHEMA_VERSION - oldest }, (_, index) => oldest + index);
  expect(Object.keys(ARCHIVE_UPGRADES).map(Number)).toEqual(expected);
});

it("marks archived schema-59 pauses as operator pauses", () => {
  using archive = new DatabaseSync(":memory:");
  archive.exec(`CREATE TABLE runs (pause_state TEXT, lifecycle_json TEXT);
    INSERT INTO runs VALUES ('paused', '{"pause":{"state":"paused"}}'), (NULL, '{}')`);
  const upgrade = ARCHIVE_UPGRADES[59];
  expect(upgrade).toBeDefined();
  upgrade?.(archive, 2);
  expect(archive.prepare("SELECT pause_state AS state, json_extract(lifecycle_json,'$.pause.origin') AS origin FROM runs ORDER BY rowid").all())
    .toEqual([{ state: "paused", origin: "operator" }, { state: null, origin: null }]);
});

import { expect, it } from "vitest";
import { ARCHIVE_UPGRADES } from "../../../../src/backend/storage/sqlite/isolated-history-store.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";

it("has an archive upgrade step for every schema from the oldest archive to the current one", () => {
  const versions = Object.keys(ARCHIVE_UPGRADES).map(Number);
  const oldest = Math.min(...versions);
  const expected = Array.from({ length: CURRENT_AUTHORITY_SCHEMA_VERSION - oldest }, (_, index) => oldest + index);
  expect(versions.sort((a, b) => a - b)).toEqual(expected);
});

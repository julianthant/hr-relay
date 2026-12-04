import { CHECK_CLOSURE_TABLES } from "../../../support/fixtures/storage/check-closure-store.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { AUTHORITY_DERIVED_TABLES, AUTHORITY_TABLE_REGISTRY } from "../../../../src/models/config/authority.js";
import { foundationFixture } from "../../../support/helpers/database-foundation/fixtures.js";

// Independent target literals detect missing and extra physical tables.
const CURRENT_TABLES = [
  ...CHECK_CLOSURE_TABLES,
  "assistant_actions",
  "assistant_applied_edits",
  "assistant_chain_steps",
  "assistant_chains",
  "assistant_chats",
  "assistant_run_watches",
].sort();
it("fresh native authority has the exact current physical inventory", async () => {
  const f = await foundationFixture();
  try {
    const raw = new DatabaseSync(f.path, { readOnly: true });
    try {
      const actual = raw.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => String(row.name));
      assert.equal(CURRENT_TABLES.length, 56);
      assert.deepEqual(actual, [...CURRENT_TABLES, ...AUTHORITY_DERIVED_TABLES].sort());
      assert.deepEqual(AUTHORITY_TABLE_REGISTRY.map(row => row.name).sort(), CURRENT_TABLES);
      assert.equal(raw.prepare("PRAGMA user_version").get()?.user_version, CURRENT_AUTHORITY_SCHEMA_VERSION);
    } finally { raw.close(); }
  } finally { await f.dispose(); }
});

import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { z } from "zod";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { validateAuthorityStore } from "../../../../src/backend/storage/sqlite/authority-change-admission.js";
import { AUTHORITY_TABLE_REGISTRY } from "../../../../src/models/config/authority.js";
import { CHECK_CLOSURE_TABLES } from "../../../support/fixtures/storage/authority-table-inventory.js";
import { seedCheckClosureStore } from "../../../support/fixtures/storage/check-closure-store.js";

it("seeds one authority store that passes the whole-store check", async () => {
  const store = await seedCheckClosureStore();
  const raw = new DatabaseSync(store.databasePath, { readOnly: true });
  try {
    expect(() => validateAuthorityStore(raw)).not.toThrow();
    expect(() => inspectNativeAuthority(raw)).not.toThrow();
    const populated = AUTHORITY_TABLE_REGISTRY.map(({ name }) => name).filter(name =>
      z.object({ n: z.number().int() }).parse(raw.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get()).n > 0).sort();
    expect(populated).toEqual(CHECK_CLOSURE_TABLES);
  } finally { raw.close(); store.closeDatabase(); await store.cleanup(); }
});

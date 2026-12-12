import { afterAll, expect, it } from "vitest";
import { createProfileFixtureSet } from "../../../../support/helpers/admission-fixture.js";
import { AuthorityDatabase } from "../../../../support/helpers/synthetic-storage-admission.js";
import { CONFIG_SNAPSHOT } from "../../../../support/fixtures/phase1c-contract-fixtures.js";

const profiles = createProfileFixtureSet();
afterAll(() => profiles.close());

it("exposes decoded change entries only in the caller's read snapshot", async () => {
  const profile = await profiles.create();
  try {
    using observer = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 500, migrationOwner: "change-page-observer" });
    using writer = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 500, migrationOwner: "change-page-writer" });
    const before = observer.changes.capturedChangeKey().changeLogSeq;
    expect(() => observer.changes.readChangePage(before)).toThrow("change-page-read-snapshot-required");
    observer.withAuthorityReadSnapshot(() => {
      expect(observer.changes.readChangePage(before)).toEqual([]);
      writer.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
      expect(observer.changes.readChangePage(before)).toEqual([]);
    });
    const entries = observer.withAuthorityReadSnapshot(() => observer.changes.readChangePage(before));
    expect(entries[0]).toMatchObject({ seq: before + 1, op: "insert" });
    expect(Object.keys(entries[0] ?? {}).sort()).toEqual(["keys", "op", "rowKey", "seq", "table"]);
  } finally { await profile.close(); }
});

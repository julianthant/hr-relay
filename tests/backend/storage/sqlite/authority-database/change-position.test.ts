import { DatabaseSync } from "node:sqlite";
import { afterAll, expect, it, vi } from "vitest";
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

it("observes prepared and memoized reads per render and closes observation on failure", async () => {
  const profile = await profiles.create();
  try {
    using database = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 500, migrationOwner: "read-observer" });
    database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const { runs } = database.authority;
    const id = "a1000000-0000-4000-8000-000000000012";
    const tables = new Set<string>();
    const read = () => database.changes.observeReads(table => tables.add(table), () => {
      expect(runs.get(id)).toBeUndefined();
      expect(database.authority.failures.listByRuns([id]).size).toBe(0);
      const queries = vi.spyOn(DatabaseSync.prototype, "prepare");
      try {
        expect(runs.admission()).toEqual({ state: "open" });
        expect(runs.admission()).toEqual({ state: "open" });
        expect(queries.mock.calls.filter(([sql]) => sql.includes("AS hold FROM commands held"))).toHaveLength(1);
      } finally { queries.mockRestore(); }
    });
    expect(read).toThrow("authority-observation-snapshot-required");
    database.withAuthorityReadSnapshot(() => {
      runs.get(id);
      database.authority.failures.listByRuns([id]);
      runs.admission();
      read();
      expect(tables.has("runs")).toBe(true);
      expect(tables.has("run_failures")).toBe(true);
      expect(tables.has("commands")).toBe(true);
      const first = new Set(tables);
      tables.clear();
      read();
      expect(tables).toEqual(first);
      expect(() => database.changes.observeReads(table => tables.add(table), () => {
        throw new Error("render failed");
      })).toThrow("render failed");
      tables.clear();
      database.authority.workerSlots.list();
      expect(tables.size).toBe(0);
      database.changes.observeReads(table => tables.add(table), () => database.authority.workerSlots.list());
      expect(tables.has("worker_slots")).toBe(true);
    });
  } finally { await profile.close(); }
});

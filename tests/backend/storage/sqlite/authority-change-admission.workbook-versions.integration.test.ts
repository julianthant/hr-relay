import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { admitChanges, changeLogBaseline, readAuthorityChanges, validateAuthorityChanges, validateAuthorityStore } from "../../../../src/backend/storage/sqlite/authority-change-admission.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { payloadJson } from "../../../../src/backend/storage/sqlite/workbook-storage-shared.js";
import { seedCheckClosureStore } from "../../../support/fixtures/storage/check-closure-store.js";
import { dropGuardTriggers, logCursor } from "../../../support/fixtures/storage/raw-authority-writer.js";
import { seedWorkbookRunVersion, workbook } from "../../../support/fixtures/storage/workbook-no-versions.js";
import { traceSqliteStatements } from "../../../perf/sqlite-statement-counter.js";

type Edit = (raw: DatabaseSync, world: World) => void;
type World = Readonly<{ libraryId: string; retainedDigest: string; runOnlyDigest: string }>;

const versionId = (libraryId: string, version: string) => JSON.stringify([libraryId, version]);
const DIGEST_FILTER = "json_extract(payload_json,'$.workbookDigest') IN (SELECT value FROM json_each(?))";

function verdict(work: () => unknown): string | undefined {
  try {
    work();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function storedDigest(raw: DatabaseSync, libraryId: string, value: string): string {
  return z.object({ workbookDigest: z.string() }).parse(JSON.parse(payloadJson(raw, { workbook: workbook(libraryId, value) }))).workbookDigest;
}

function insertVersion(raw: DatabaseSync, id: string, payload: Readonly<{ libraryId: string; versionId: string; workbookDigest: string }>): void {
  raw.prepare("INSERT INTO workbook_run_versions(id,payload_json) VALUES (?,?)").run(id, JSON.stringify({ ...payload, contentRevision: null }));
}

function planLines(raw: DatabaseSync, sql: string): readonly string[] {
  return raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => z.object({ detail: z.string() }).parse(row).detail);
}

const CASES: readonly (readonly [string, "valid" | "refused", Edit])[] = [
  ["inserts a version of content another version already retains", "valid", (raw, { libraryId, retainedDigest }) => {
    insertVersion(raw, versionId(libraryId, "reused"), { libraryId, versionId: "reused", workbookDigest: retainedDigest });
  }],
  ["inserts a version whose key names another version", "refused", (raw, { libraryId, retainedDigest }) => {
    insertVersion(raw, versionId(libraryId, "other"), { libraryId, versionId: "mismatched", workbookDigest: retainedDigest });
  }],
  ["inserts a version whose content belongs to another workbook", "refused", (raw, { libraryId }) => {
    const workbookDigest = storedDigest(raw, "another-library", "foreign");
    insertVersion(raw, versionId(libraryId, "foreign"), { libraryId, versionId: "foreign", workbookDigest });
  }],
  ["deletes content only a version retains", "refused", (raw, { runOnlyDigest }) => {
    expect(raw.prepare("DELETE FROM workbook_payloads WHERE digest=?").run(runOnlyDigest).changes).toBe(1);
  }],
  ["deletes and reinserts the content a version retains", "valid", (raw, { runOnlyDigest }) => {
    const { payload_json: json } = z.object({ payload_json: z.string() }).parse(raw.prepare("SELECT payload_json FROM workbook_payloads WHERE digest=?").get(runOnlyDigest));
    raw.prepare("DELETE FROM workbook_payloads WHERE digest=?").run(runOnlyDigest);
    raw.prepare("INSERT INTO workbook_payloads(digest,payload_json) VALUES (?,?)").run(runOnlyDigest, json);
  }],
  ["moves a version to a new key that names its content", "valid", (raw, { libraryId }) => {
    expect(raw.prepare("UPDATE workbook_run_versions SET id=?, payload_json=json_set(payload_json,'$.versionId','moved') WHERE id=?")
      .run(versionId(libraryId, "moved"), versionId(libraryId, "run-only")).changes).toBe(1);
  }],
  ["moves a version to a new key that names another version", "refused", (raw, { libraryId }) => {
    expect(raw.prepare("UPDATE workbook_run_versions SET id=? WHERE id=?").run(versionId(libraryId, "moved"), versionId(libraryId, "run-only")).changes).toBe(1);
  }],
  ["rewrites retained content under another digest", "refused", (raw, { runOnlyDigest }) => {
    expect(raw.prepare("UPDATE workbook_payloads SET digest=? WHERE digest=?").run("f".repeat(64), runOnlyDigest).changes).toBe(1);
  }],
  ["stores content no version retains", "valid", raw => { storedDigest(raw, "another-library", "unreferenced"); }],
  ["replaces removed content with an invalid hash", "refused", (raw, { libraryId, runOnlyDigest }) => {
    raw.prepare("DELETE FROM workbook_payloads WHERE digest=?").run(runOnlyDigest);
    raw.prepare("INSERT INTO workbook_payloads(digest,payload_json) VALUES (?,?)").run(runOnlyDigest, canonicalJsonStringify(workbook(libraryId, "replacement")));
  }],
  ["no-op updates retained content", "valid", (raw, { runOnlyDigest }) => {
    raw.prepare("UPDATE workbook_payloads SET payload_json=payload_json WHERE digest=?").run(runOnlyDigest);
  }],
  ["inserts a version pointing to absent content", "refused", (raw, { libraryId }) => {
    insertVersion(raw, versionId(libraryId, "absent"), { libraryId, versionId: "absent", workbookDigest: "f".repeat(64) });
  }],
  ["removes old content and inserts different valid content", "refused", (raw, { libraryId, runOnlyDigest }) => {
    raw.prepare("DELETE FROM workbook_payloads WHERE digest=?").run(runOnlyDigest);
    storedDigest(raw, libraryId, "replacement");
  }],
];

describe("retained workbook version admission", () => {
  let store: Awaited<ReturnType<typeof seedCheckClosureStore>>;
  let raw: DatabaseSync;
  let world: World;
  beforeAll(async () => {
    store = await seedCheckClosureStore();
    store.closeDatabase();
    raw = new DatabaseSync(store.databasePath);
    expect(seedWorkbookRunVersion(raw)).toBe(1);
    const libraryId = z.object({ id: z.string() }).parse(raw.prepare("SELECT id FROM workbook_library ORDER BY id LIMIT 1").get()).id;
    const retainedDigest = z.object({ digest: z.string() }).parse(raw.prepare("SELECT json_extract(payload_json,'$.workbookDigest') AS digest FROM workbook_run_versions WHERE id=?")
      .get(versionId(libraryId, "retained-fixture"))).digest;
    const runOnlyDigest = storedDigest(raw, libraryId, "run-only");
    insertVersion(raw, versionId(libraryId, "run-only"), { libraryId, versionId: "run-only", workbookDigest: runOnlyDigest });
    world = { libraryId, retainedDigest, runOnlyDigest };
    raw.exec("PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE");
  });
  afterAll(async () => {
    raw.exec("ROLLBACK");
    raw.close();
    await store.cleanup();
  });

  function admit(edit: Edit) {
    raw.exec("SAVEPOINT version_case");
    try {
      dropGuardTriggers(raw);
      const cursor = logCursor(raw);
      edit(raw, world);
      const changes = readAuthorityChanges(raw, cursor);
      const whole = verdict(() => validateAuthorityStore(raw));
      let route: string | undefined;
      const { value: scoped, statements } = traceSqliteStatements(() => verdict(() => { route = validateAuthorityChanges(raw, changes, []); }));
      const versionReads = statements.map(({ sql }) => sql).filter(sql => /\bAS retained FROM workbook_run_versions\b/u.test(sql))
        .map(sql => ({ sql, plan: planLines(raw, sql) }));
      return { whole, scoped, route, versionReads };
    } finally { raw.exec("ROLLBACK TO version_case; RELEASE version_case"); }
  }

  it("starts from a store the whole-store check accepts", () => {
    expect(verdict(() => validateAuthorityStore(raw))).toBeUndefined();
  });

  it.each(CASES)("%s: the scoped check reaches the whole-store verdict", (_label, expected, edit) => {
    const { whole, scoped, route } = admit(edit);
    expect(whole === undefined ? "valid" : "refused").toBe(expected);
    expect(scoped).toBe(whole);
    if (scoped === undefined) expect(route).toBe("scoped");
  });

  it("reads an inserted or moved version by its key, never by a scan of every retained version", () => {
    for (const [, , edit] of [CASES[0], CASES[5]]) {
      const { versionReads } = admit(edit);
      expect(versionReads.length).toBeGreaterThan(0);
      expect(versionReads.flatMap(({ plan }) => plan.filter(line => /^SCAN workbook_run_versions\b/u.test(line)))).toEqual([]);
      expect(versionReads.flatMap(({ plan }) => plan)).toContainEqual(expect.stringMatching(/^SEARCH workbook_run_versions USING INDEX sqlite_autoindex_workbook_run_versions_1 \(id=\?\)/u));
    }
  });

  it("finds the versions a content removal affects through one lookup filtered to the removed digest", () => {
    const { versionReads } = admit(CASES[3][2]);
    expect(versionReads).toHaveLength(1);
    expect(versionReads[0].sql.replace(/\s+/gu, " ")).toContain(DIGEST_FILTER);
  });

  it("blocks even a same-key payload update with the native immutable guard", () => {
    expect(() => CASES[10][2](raw, world)).toThrow("workbook-evidence-immutable");
  });

  it("refuses a valid-hash rekey with consistent references through reader admission after schema tampering", () => {
    raw.exec("SAVEPOINT rekey_case");
    try {
      const reader = changeLogBaseline(raw);
      dropGuardTriggers(raw);
      const json = canonicalJsonStringify(workbook(world.libraryId, "rekeyed")), digest = sha256Hex(json);
      expect(raw.prepare("UPDATE workbook_payloads SET digest=?,payload_json=? WHERE digest=?").run(digest, json, world.runOnlyDigest).changes).toBe(1);
      expect(raw.prepare("UPDATE workbook_run_versions SET payload_json=json_set(payload_json,'$.workbookDigest',?) WHERE id=?")
        .run(digest, versionId(world.libraryId, "run-only")).changes).toBe(1);
      expect(verdict(() => validateAuthorityStore(raw))).toBeUndefined();
      expect(() => admitChanges(raw, reader, "all", 0)).toThrow("authority-native-schema-shape-mismatch");
      expect(reader.wholeStore).toBe(true);
      expect(reader.failed).toBe("authority");
      expect(reader.schemaCookie).not.toBe(changeLogBaseline(raw).schemaCookie);
    } finally { raw.exec("ROLLBACK TO rekey_case; RELEASE rekey_case"); }
  });

  it("rechecks no retained version for an unrelated insert or same-key payload update", () => {
    expect(admit(CASES[8][2]).versionReads).toEqual([]);
    expect(admit(CASES[10][2]).versionReads).toEqual([]);
  });
});

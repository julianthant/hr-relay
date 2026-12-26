import { existsSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { ARCHIVE_UPGRADES, attachHistoryArchive, writeHistoryArchive } from "../../../../src/backend/storage/sqlite/isolated-history-store.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { ConfigSnapshotRecordSchema } from "../../../../src/models/config/snapshot.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { ProfileDatabaseBindingSchema } from "../../../../src/models/profiles/profile.js";
import { IsoInstantSchema } from "../../../../src/rules/identity/ids.js";
import { CONFIG_SNAPSHOT, NOW, UUID_1, UUID_2 } from "../../../support/fixtures/phase1c-contract-fixtures.js";

it("has an archive upgrade step for every schema from the oldest archive to the current one", () => {
  const oldest = 39;
  const expected = Array.from({ length: CURRENT_AUTHORITY_SCHEMA_VERSION - oldest }, (_, index) => oldest + index);
  expect(Object.keys(ARCHIVE_UPGRADES).map(Number)).toEqual(expected);
});

it("gives schema-62 archive snapshots the default Assistant binding", () => {
  using archive = new DatabaseSync(":memory:");
  archive.exec("CREATE TABLE settings_snapshots (id TEXT PRIMARY KEY, payload_json TEXT)");
  const { shortcuts, ...otherPreferences } = CONFIG_SNAPSHOT.preferences;
  const { assistant: _assistant, ...bindings } = shortcuts.bindings;
  const preferences = { ...otherPreferences, shortcuts: { ...shortcuts, bindings } };
  const payload = canonicalJsonStringify({ ...CONFIG_SNAPSHOT, preferences, preferencesFingerprint: sha256Hex(canonicalJsonStringify(preferences)) });
  archive.prepare("INSERT INTO settings_snapshots VALUES (?, ?)").run(CONFIG_SNAPSHOT.configSnapshotId, payload);

  const upgrade = ARCHIVE_UPGRADES[62];
  expect(upgrade).toBeDefined();
  upgrade?.(archive, 2);

  const row = archive.prepare("SELECT payload_json FROM settings_snapshots").get();
  const snapshot = ConfigSnapshotRecordSchema.parse(JSON.parse(String(row?.payload_json)));
  expect(snapshot.preferences.shortcuts.bindings).toEqual({ ...bindings, assistant: ["Meta+j"] });
  expect(snapshot.fingerprint).toBe(CONFIG_SNAPSHOT.fingerprint);
});

it("marks archived schema-59 pauses as operator pauses", () => {
  using archive = new DatabaseSync(":memory:");
  archive.exec(`CREATE TABLE runs (pause_state TEXT, lifecycle_json TEXT);
    INSERT INTO runs VALUES ('paused', '{"pause":{"state":"paused"}}'), (NULL, '{}');
    CREATE TABLE run_results (terminal_run_json TEXT, payload_json TEXT);
    INSERT INTO run_results VALUES ('{"pause":{"state":"requested"}}', '{"result":1}'), ('{}', '{"result":2}')`);
  const upgrade = ARCHIVE_UPGRADES[59];
  expect(upgrade).toBeDefined();
  upgrade?.(archive, 2);
  expect(archive.prepare("SELECT pause_state AS state, json_extract(lifecycle_json,'$.pause.origin') AS origin FROM runs ORDER BY rowid").all())
    .toEqual([{ state: "paused", origin: "operator" }, { state: null, origin: null }]);
  expect(archive.prepare("SELECT terminal_run_json, payload_json FROM run_results ORDER BY rowid").all())
    .toEqual([{ terminal_run_json: '{"pause":{"state":"requested","origin":"operator"}}', payload_json: '{"result":1}' },
      { terminal_run_json: '{}', payload_json: '{"result":2}' }]);
});

it("leaves a hot archive journal intact for validation and recovers it only during upgrade", () => {
  using root = mkdtempDisposableSync(join(tmpdir(), "history-restart-"));
  using local = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  for (const migration of SQLITE_MIGRATIONS) for (const sql of migration.statements) local.exec(sql);
  const binding = ProfileDatabaseBindingSchema.parse({ installationId: UUID_1, profileId: UUID_2 });
  const source = join(root.path, "source.sqlite");
  const path = join(root.path, "archive.sqlite");
  const journal = path + "-journal";
  writeHistoryArchive(local, source, binding, { at: IsoInstantSchema.parse(NOW) });
  {
    using writer = new DatabaseSync(source);
    writer.exec(`PRAGMA journal_mode=DELETE;
      PRAGMA cache_size=5;
      UPDATE history_header SET format=2;
      CREATE TABLE spill AS WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<128)
        SELECT i, zeroblob(2048) AS padding FROM n;
      BEGIN IMMEDIATE;
      UPDATE history_header SET format=99;
      UPDATE spill SET i=-i`);
    writeFileSync(path, readFileSync(source), { mode: 0o600 });
    writeFileSync(journal, readFileSync(source + "-journal"), { mode: 0o600 });
    writer.exec("ROLLBACK");
  }
  const before = readFileSync(path);
  const rollback = readFileSync(journal);
  expect(() => attachHistoryArchive(local, path, binding, "validate")).toThrow(expect.objectContaining({ errcode: 776 }));
  expect(readFileSync(path).equals(before)).toBe(true);
  expect(readFileSync(journal).equals(rollback)).toBe(true);
  const refused = Object.assign(new Error("archive read refused"), { errcode: 8 });
  {
    using probe = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementationOnce(() => {
      throw refused;
    });
    expect(() => attachHistoryArchive(local, path, binding, "upgrade")).toThrow(refused);
    expect(probe).toHaveBeenCalledTimes(1);
  }
  attachHistoryArchive(local, path, binding, "upgrade");
  expect(existsSync(journal)).toBe(false);
  expect(local.prepare("SELECT format FROM history.history_header").get()?.format).toBe(3);
  expect(local.prepare("SELECT count(*) AS n FROM history.spill WHERE i>0").get()?.n).toBe(128);
});

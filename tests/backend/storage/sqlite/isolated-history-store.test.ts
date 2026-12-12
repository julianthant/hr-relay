import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { ARCHIVE_UPGRADES } from "../../../../src/backend/storage/sqlite/isolated-history-store.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { ConfigSnapshotRecordSchema } from "../../../../src/models/config/snapshot.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";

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

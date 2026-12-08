import { mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  appendSchemaRecord, frozenSchemaDifferences, parseSchemaRecord, replaySchema,
  SCHEMA_RECORD_PATH, schemaDifferences,
} from "../../../scripts/native-schema-freeze.js";
import { SQLITE_MIGRATIONS } from "../../../src/backend/storage/sqlite/migrations.js";
import { developmentRatchetTarget, readDevelopmentBaseline } from "../tooling/helpers/development-ratchet.js";
import { APPENDED_ENTRY, CHAIN_STATES, EDITED_ENTRY, FROZEN_ENTRY, INSERTED_ENTRY, PREMATURE_WORKBOOK_TABLE, REORDERED_CHAIN_STATES } from "./fixtures/native-schema-regressions.js";

const record = parseSchemaRecord(readFileSync(SCHEMA_RECORD_PATH, "utf8"));

it("records the replay of every authority migration", () => {
  const differences = schemaDifferences(record, replaySchema(SQLITE_MIGRATIONS));
  expect(differences, differences.join("\n")).toEqual([]);
});

it.skipIf(developmentRatchetTarget() !== "development")("preserves the schema entries frozen on development", () => {
  const frozen = readDevelopmentBaseline(SCHEMA_RECORD_PATH, parseSchemaRecord, () => []);
  const differences = frozenSchemaDifferences(frozen, record);
  expect(differences, differences.join("\n")).toEqual([]);
});

it("names both version 50 tables affected by the historical chain state reorder", () => {
  const migrations = SQLITE_MIGRATIONS.filter(({ version }) => version <= 50).map(migration => migration.version === 50
    ? { ...migration, statements: migration.statements.map(sql => sql.replace(CHAIN_STATES, REORDERED_CHAIN_STATES)) }
    : migration);
  expect(schemaDifferences(record.filter(([version]) => version <= 50), replaySchema(migrations))).toEqual([
    "version 50: changed table assistant_chain_steps",
    "version 50: changed table assistant_chains",
  ]);
});

it("names the workbook run versions table when it is added to version 59", () => {
  const migrations = SQLITE_MIGRATIONS.filter(({ version }) => version <= 59).map(migration => migration.version === 59
    ? { ...migration, statements: [...migration.statements, PREMATURE_WORKBOOK_TABLE] }
    : migration);
  expect(schemaDifferences(record.filter(([version]) => version <= 59), replaySchema(migrations))).toEqual([
    "version 59: added table workbook_run_versions",
  ]);
});

it("rejects changes to frozen entries while allowing later versions", () => {
  const frozen = parseSchemaRecord(FROZEN_ENTRY);
  expect(frozenSchemaDifferences(frozen, parseSchemaRecord(FROZEN_ENTRY + APPENDED_ENTRY))).toEqual([]);
  expect(frozenSchemaDifferences(frozen, parseSchemaRecord(EDITED_ENTRY + APPENDED_ENTRY))).toEqual([
    "version 61: changed table workbook_run_versions",
  ]);
  expect(frozenSchemaDifferences(frozen, parseSchemaRecord(APPENDED_ENTRY))).toContain("version 61: removed entry");
  expect(frozenSchemaDifferences(frozen, parseSchemaRecord(INSERTED_ENTRY + FROZEN_ENTRY))).toContain("version 60: added entry");
});

it("appends new entries and refuses to rewrite earlier entries", () => {
  using temp = mkdtempDisposableSync(join(tmpdir(), "relay-native-schema-freeze-"));
  const path = join(temp.path, "schema.jsonl");
  writeFileSync(path, FROZEN_ENTRY);
  expect(() => appendSchemaRecord(path, parseSchemaRecord(EDITED_ENTRY + APPENDED_ENTRY)))
    .toThrow("version 61: changed table workbook_run_versions");
  expect(readFileSync(path, "utf8")).toBe(FROZEN_ENTRY);
  appendSchemaRecord(path, parseSchemaRecord(FROZEN_ENTRY + APPENDED_ENTRY));
  appendSchemaRecord(path, parseSchemaRecord(FROZEN_ENTRY + APPENDED_ENTRY));
  expect(readFileSync(path, "utf8")).toBe(FROZEN_ENTRY + APPENDED_ENTRY);
});

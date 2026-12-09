import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { normalizedNativeSchema } from "../src/backend/storage/sqlite/authority-inspection.js";
import { SQLITE_MIGRATIONS } from "../src/backend/storage/sqlite/migrations.js";
import { execMigrationStatement } from "../src/backend/storage/sqlite/worker-custody-migration.js";

export const SCHEMA_RECORD_PATH = "tests/architecture/storage/fixtures/native-schema.jsonl";

const SchemaEntry = z.tuple([
  z.int().positive(),
  z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/u).nullable()),
]);
type SchemaRecord = readonly z.infer<typeof SchemaEntry>[];
type Migration = Readonly<{ version: number; statements: readonly string[] }>;

const NativeRows = z.array(z.strictObject({
  type: z.string(),
  name: z.string(),
  table: z.string(),
  sql: z.string(),
}));

export function parseSchemaRecord(content: string): SchemaRecord {
  if (content === "") return [];
  if (!content.endsWith("\n")) throw new Error("The native schema record must end with a newline");
  let previousVersion = 0;
  return content.slice(0, -1).split("\n").map(line => {
    const entry = SchemaEntry.parse(JSON.parse(line));
    if (entry[0] <= previousVersion) throw new Error(`Out-of-order native schema entry for version ${entry[0]}`);
    previousVersion = entry[0];
    return entry;
  });
}

function nativeDigests(database: DatabaseSync): Map<string, string> {
  const rows = NativeRows.parse(JSON.parse(normalizedNativeSchema(database)));
  return new Map(rows.map(row => [`${row.type} ${row.name}`, createHash("sha256").update(JSON.stringify(row)).digest("hex")]));
}

function changedKeys<K extends number | string, V>(before: ReadonlyMap<K, V>, after: ReadonlyMap<K, V>): K[] {
  return [...new Set([...before.keys(), ...after.keys()])].sort().filter(key => before.get(key) !== after.get(key));
}

export function replaySchema(migrations: readonly Migration[]): SchemaRecord {
  using database = new DatabaseSync(":memory:");
  let previous = new Map<string, string>();
  let previousVersion = 0;
  return migrations.map(({ version, statements }) => {
    if (version <= previousVersion) throw new Error(`Out-of-order migration for version ${version}`);
    previousVersion = version;
    for (const statement of statements) execMigrationStatement(database, statement);
    const current = nativeDigests(database);
    const changes = Object.fromEntries(changedKeys(previous, current).map(key => [key, current.get(key) ?? null]));
    previous = current;
    return [version, changes];
  });
}

function objectDifferences(version: number, before: SchemaRecord[number][1], after: SchemaRecord[number][1]): string[] {
  const previous = new Map(Object.entries(before));
  const current = new Map(Object.entries(after));
  return changedKeys(previous, current).map(key => {
    if (!previous.has(key)) return `version ${version}: added ${key}`;
    if (!current.has(key)) return `version ${version}: removed ${key}`;
    return `version ${version}: changed ${key}`;
  });
}

export function schemaDifferences(expected: SchemaRecord, actual: SchemaRecord): string[] {
  const before = new Map(expected);
  const after = new Map(actual);
  return [...new Set([...before.keys(), ...after.keys()])].sort((a, b) => a - b).flatMap(version => {
    const previous = before.get(version);
    const current = after.get(version);
    if (!previous) return [`version ${version}: added entry`];
    if (!current) return [`version ${version}: removed entry`];
    return objectDifferences(version, previous, current);
  });
}

export function frozenSchemaDifferences(frozen: SchemaRecord, candidate: SchemaRecord): string[] {
  return schemaDifferences(frozen, candidate.slice(0, frozen.length));
}

export function appendSchemaRecord(path: string, candidate: SchemaRecord): void {
  const frozen = existsSync(path) ? parseSchemaRecord(readFileSync(path, "utf8")) : [];
  const differences = frozenSchemaDifferences(frozen, candidate);
  if (differences.length !== 0) throw new Error(`Refusing to rewrite the native schema record:\n${differences.join("\n")}`);
  const added = candidate.slice(frozen.length).map(entry => `${JSON.stringify(entry)}\n`).join("");
  if (added) appendFileSync(path, added);
}

if (import.meta.main) appendSchemaRecord(SCHEMA_RECORD_PATH, replaySchema(SQLITE_MIGRATIONS));

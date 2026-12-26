import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { PredecessorWorkbookSnapshotSchema, PredecessorWorkbookStateSchema } from "../../../models/dashboard/workbook-library.js";
import { decodeSavedWorkbook, encodeSavedWorkbook, SavedWorkbookWireSchema, WorkbookTypeSchema, type SavedWorkbook } from "../../../models/dashboard/workbooks.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { WorkbookLibraryError } from "../../workbooks/workbook-library-error.js";
import { WORKBOOK_NO_VERSIONS_SCHEMA_VERSION, WORKBOOK_RUN_VERSIONS_SCHEMA_VERSION } from "../../../models/config/authority-schema-versions.js";
import { ASSISTANT_APPLIED_EDITS_STATEMENTS } from "./assistant-applied-edits.js";
import { validateRunWorkbookVersions, validateWorkbookPayload } from "./workbook-library-upgrade.js";
import { changeLogTriggers } from "./authority-change-log.js";
import { availableVersionName, parseWorkbookRow, payloadJson, stored, versionNames } from "./workbook-storage-shared.js";

export const WORKBOOK_LIBRARY_MIGRATION = Object.freeze({
  id: "workbook-library",
  statements: Object.freeze([
    `CREATE TABLE workbook_library (
      id TEXT PRIMARY KEY, version INTEGER NOT NULL CHECK(version>0),
      created_at TEXT NOT NULL, saved_at TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json))
    ) STRICT`,
    `CREATE TABLE workbook_library_history (
      workbook_id TEXT NOT NULL REFERENCES workbook_library(id), version INTEGER NOT NULL CHECK(version>0),
      created_at TEXT NOT NULL, saved_at TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), PRIMARY KEY(workbook_id,version)
    ) STRICT`,
    `CREATE TRIGGER workbook_library_history_immutable BEFORE UPDATE ON workbook_library_history BEGIN SELECT RAISE(ABORT,'workbook-history-immutable'); END`,
    `CREATE TRIGGER workbook_library_history_retained BEFORE DELETE ON workbook_library_history BEGIN SELECT RAISE(ABORT,'workbook-history-retained'); END`,
    `CREATE TRIGGER workbook_library_history_no_replace BEFORE INSERT ON workbook_library_history WHEN EXISTS(SELECT 1 FROM workbook_library_history WHERE workbook_id=NEW.workbook_id AND version=NEW.version) BEGIN SELECT RAISE(ABORT,'workbook-history-immutable'); END`,
  ]),
});

export const INITIAL_WORKBOOK_TYPE = Object.freeze({ id: 'general', name: 'General workbook', keyFieldId: null, fields: Object.freeze([]), defaultWorkbookId: null });

export function hasOnlyInitialWorkbookType(database: DatabaseSync): boolean {
  const rows = database.prepare('SELECT id,payload_json FROM workbook_types').all();
  if (rows.length !== 1) return false;
  const row = z.strictObject({ id: z.string(), payload_json: z.string() }).parse(rows[0]);
  const value = WorkbookTypeSchema.parse(JSON.parse(row.payload_json));
  return row.id === INITIAL_WORKBOOK_TYPE.id && canonicalJsonStringify(value) === canonicalJsonStringify(INITIAL_WORKBOOK_TYPE);
}

export const WORKBOOK_MASTER_MIGRATION = Object.freeze({ version: 13, statements: [
  `ALTER TABLE workbook_library ADD COLUMN metadata_json TEXT NOT NULL DEFAULT '{"typeId":"general","sharePoint":null}' CHECK(json_valid(metadata_json))`,
  `ALTER TABLE workbook_library ADD COLUMN ownership_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(ownership_json))`,
  `CREATE TABLE workbook_creations (id TEXT PRIMARY KEY REFERENCES workbook_library(id), payload_json TEXT NOT NULL CHECK(json_valid(payload_json))) STRICT`,
  `INSERT INTO workbook_creations SELECT workbook_id,payload_json FROM workbook_library_history WHERE version=1`,
  `CREATE TABLE workbook_versions (workbook_id TEXT NOT NULL REFERENCES workbook_library(id), name TEXT NOT NULL, provenance TEXT NOT NULL CHECK(provenance IN ('operator','migration')), version INTEGER NOT NULL, created_at TEXT NOT NULL, saved_at TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), PRIMARY KEY(workbook_id,name)) STRICT`,
  `INSERT INTO workbook_versions SELECT workbook_id,'Saved revision '||version,'migration',version,created_at,saved_at,payload_json FROM workbook_library_history`,
  `DROP TRIGGER workbook_library_history_retained`, `DROP TABLE workbook_library_history`,
  `ALTER TABLE workbook_versions RENAME TO workbook_library_history`,
  `CREATE TABLE workbook_types (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL CHECK(json_valid(payload_json))) STRICT`,
  `INSERT INTO workbook_types(id,payload_json) VALUES('${INITIAL_WORKBOOK_TYPE.id}','${JSON.stringify(INITIAL_WORKBOOK_TYPE)}')`,
  `CREATE TABLE workbook_operations (sequence INTEGER PRIMARY KEY AUTOINCREMENT, workbook_id TEXT NOT NULL REFERENCES workbook_library(id), operation_id TEXT NOT NULL, digest TEXT NOT NULL, request_json TEXT NOT NULL CHECK(json_valid(request_json)), receipt_json TEXT CHECK(receipt_json IS NULL OR json_valid(receipt_json)), UNIQUE(workbook_id,operation_id)) STRICT`,
  ...['workbook_creations', 'workbook_library_history'].flatMap(table => [
    `CREATE TRIGGER ${table}_immutable BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(ABORT,'workbook-evidence-immutable'); END`,
    `CREATE TRIGGER ${table}_retained BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT,'workbook-evidence-retained'); END`,
  ]),
  `CREATE TRIGGER workbook_library_history_no_replace BEFORE INSERT ON workbook_library_history WHEN EXISTS(SELECT 1 FROM workbook_library_history WHERE workbook_id=NEW.workbook_id AND name=NEW.name) BEGIN SELECT RAISE(ABORT,'workbook-evidence-immutable'); END`,
  `CREATE TRIGGER workbook_creations_no_replace BEFORE INSERT ON workbook_creations WHEN EXISTS(SELECT 1 FROM workbook_creations WHERE id=NEW.id) BEGIN SELECT RAISE(ABORT,'workbook-evidence-immutable'); END`,
  `CREATE TRIGGER workbook_operations_immutable BEFORE UPDATE ON workbook_operations WHEN OLD.receipt_json IS NOT NULL OR NEW.sequence IS NOT OLD.sequence OR NEW.workbook_id IS NOT OLD.workbook_id OR NEW.operation_id IS NOT OLD.operation_id OR NEW.digest IS NOT OLD.digest OR NEW.request_json IS NOT OLD.request_json BEGIN SELECT RAISE(ABORT,'workbook-operation-immutable'); END`,
  `CREATE TRIGGER workbook_operations_retained BEFORE DELETE ON workbook_operations BEGIN SELECT RAISE(ABORT,'workbook-operation-retained'); END`,
] });

export const WORKBOOK_LIBRARY_CATALOG_MIGRATION = Object.freeze({ statements: [
  `CREATE TABLE workbook_library_state (id TEXT PRIMARY KEY REFERENCES workbook_library(id), payload_json TEXT NOT NULL CHECK(json_valid(payload_json))) STRICT`,
  `CREATE TABLE workbook_library_actions (id TEXT PRIMARY KEY, workbook_id TEXT NOT NULL REFERENCES workbook_library(id), operation_id TEXT NOT NULL, digest TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), UNIQUE(workbook_id,operation_id)) STRICT`,
  `CREATE TABLE workbook_library_snapshots (id TEXT PRIMARY KEY, workbook_id TEXT NOT NULL REFERENCES workbook_library(id), payload_json TEXT NOT NULL CHECK(json_valid(payload_json))) STRICT`,
  `INSERT INTO workbook_library_snapshots SELECT json_array(id,'current'),id,json_object('id',printf('%s',json_array(id,'current')),'libraryId',id,'workbook',json_extract(payload_json,'$.workbook')) FROM workbook_library`,
  `INSERT INTO workbook_library_snapshots SELECT json_array(workbook_id,'retained:'||name),workbook_id,json_object('id',printf('%s',json_array(workbook_id,'retained:'||name)),'libraryId',workbook_id,'workbook',json_extract(payload_json,'$.workbook')) FROM workbook_library_history`,
  `INSERT INTO workbook_library_state SELECT id,json_object('libraryId',id,'revision',1,'selectedVersionId','current','removed',json('false'),
    'origin',json(CASE WHEN id LIKE 'workflow:%' THEN '{"kind":"unavailable","code":"WORKBOOK_OUTPUT_SOURCE_UNAVAILABLE"}' ELSE '{"kind":"local"}' END),
    'versions',json_array(json_object('id','current','snapshotId',printf('%s',json_array(id,'current')),'name','Saved revision '||version,'version',version,'savedAt',saved_at,'source','retained')))
    FROM workbook_library`,
  `UPDATE workbook_library_state SET payload_json=json_set(payload_json,'$.versions',json(
    (SELECT json_group_array(json(value)) FROM (
      SELECT value FROM json_each(workbook_library_state.payload_json,'$.versions')
      UNION ALL SELECT json_object('id','retained:'||name,'snapshotId',printf('%s',json_array(workbook_id,'retained:'||name)),'name',name,'version',version,'savedAt',saved_at,'source','retained')
        FROM workbook_library_history WHERE workbook_id=workbook_library_state.id
    ))))`,
  ...['UPDATE', 'DELETE'].map(operation => `CREATE TRIGGER workbook_library_actions_${operation.toLowerCase()} BEFORE ${operation} ON workbook_library_actions BEGIN SELECT RAISE(ABORT,'workbook-library-action-immutable'); END`),
  ...['UPDATE', 'DELETE'].map(operation => `CREATE TRIGGER workbook_library_snapshots_${operation.toLowerCase()} BEFORE ${operation} ON workbook_library_snapshots BEGIN SELECT RAISE(ABORT,'workbook-library-snapshot-immutable'); END`),
] });

const ACTION_UPDATE_GUARD = `CREATE TRIGGER workbook_library_actions_update BEFORE UPDATE ON workbook_library_actions BEGIN SELECT RAISE(ABORT,'workbook-library-action-immutable'); END`;
export const WORKBOOK_LIBRARY_PIN_TAGS_MIGRATION = Object.freeze({ version: 30, statements: Object.freeze([
  `CREATE TABLE workbook_pin_tags_upgrade_guard (refused INTEGER CONSTRAINT workbook_pin_tags_already_stored CHECK(refused=0)) STRICT`,
  `INSERT INTO workbook_pin_tags_upgrade_guard SELECT 1 FROM workbook_library_state
    WHERE json_type(payload_json,'$.pinned') IS NOT NULL OR json_type(payload_json,'$.tags') IS NOT NULL LIMIT 1`,
  `INSERT INTO workbook_pin_tags_upgrade_guard SELECT 1 FROM workbook_library_actions
    WHERE json_type(payload_json,'$.result.pinned') IS NOT NULL OR json_type(payload_json,'$.result.tags') IS NOT NULL LIMIT 1`,
  'DROP TABLE workbook_pin_tags_upgrade_guard',
  `UPDATE workbook_library_state SET payload_json=json_set(payload_json,'$.pinned',json('false'),'$.tags',json('[]'))`,
  'DROP TRIGGER workbook_library_actions_update',
  `UPDATE workbook_library_actions SET payload_json=json_set(payload_json,'$.result.pinned',json('false'),'$.result.tags',json('[]'))`,
  ACTION_UPDATE_GUARD,
]) });

export const WORKBOOK_LIBRARY_SYNC_STATUS_MIGRATION = Object.freeze({ version: 36, statements: Object.freeze([
  `ALTER TABLE workbook_library_state ADD COLUMN sync_json TEXT CHECK(sync_json IS NULL OR json_valid(sync_json))`,
]) });

const WORKBOOK_VERSION_NAMES_CONVERSION_ID = 'workbook-version-names:v1';
export const WORKBOOK_VERSION_NAMES_MIGRATION = Object.freeze({ version: 48, conversionId: WORKBOOK_VERSION_NAMES_CONVERSION_ID, statements: Object.freeze([
  `SELECT '${WORKBOOK_VERSION_NAMES_CONVERSION_ID}'`,
]) });

export function migrateWorkbookVersionNames(database: DatabaseSync): void {
  const update = database.prepare('UPDATE workbook_library_state SET payload_json=? WHERE id=?');
  const Row = z.strictObject({ id: z.string(), payload_json: z.string() });
  for (const raw of database.prepare('SELECT id,payload_json FROM workbook_library_state ORDER BY id').all()) {
    const row = Row.parse(raw), state = PredecessorWorkbookStateSchema.parse(JSON.parse(row.payload_json));
    const reserved = versionNames(state.versions);
    if (reserved.size === state.versions.length) continue;
    const seen = new Set<string>();
    for (const version of state.versions) {
      const name = version.name.trim();
      if (seen.has(name)) {
        version.name = availableVersionName(name, reserved);
        reserved.add(version.name);
      }
      seen.add(name);
    }
    update.run(canonicalJsonStringify(state), row.id);
  }
}

export function assertPreMasterWorkbookHistory(database: DatabaseSync): void {
  const saved = (value: unknown) => stored(() => {
    const row = parseWorkbookRow(value), record = decodeSavedWorkbook(SavedWorkbookWireSchema.parse(JSON.parse(row.payload_json)));
    if (record.libraryId !== row.id || record.version !== row.version || record.createdAt !== row.created_at || record.savedAt !== row.saved_at) throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
    return record;
  });
  const serialized = (record: SavedWorkbook) => JSON.stringify(encodeSavedWorkbook(record));
  for (const raw of database.prepare('SELECT id,version,created_at,saved_at,payload_json FROM workbook_library ORDER BY id').all()) {
    const record = saved(raw);
    const history = database.prepare('SELECT workbook_id AS id,version,created_at,saved_at,payload_json FROM workbook_library_history WHERE workbook_id=? ORDER BY version').all(record.libraryId).map(saved);
    const latest = history.at(-1);
    if (latest === undefined || history.length !== record.version || history.some((entry, index) => entry.version !== index + 1) || serialized(latest) !== serialized(record)) {
      throw new WorkbookLibraryError('WORKBOOK_STORAGE_CORRUPT');
    }
  }
}

const PAYLOAD_TABLES = Object.freeze([
  { table: 'workbook_library', schema: SavedWorkbookWireSchema },
  { table: 'workbook_creations', schema: SavedWorkbookWireSchema },
  { table: 'workbook_library_history', schema: SavedWorkbookWireSchema },
  { table: 'workbook_library_snapshots', schema: PredecessorWorkbookSnapshotSchema },
] as const);
const RETAINED_UPDATE_GUARDS = ['workbook_creations_immutable', 'workbook_library_history_immutable', 'workbook_library_snapshots_update'].map(name => {
  const statement = [...WORKBOOK_MASTER_MIGRATION.statements, ...WORKBOOK_LIBRARY_CATALOG_MIGRATION.statements].find(candidate => candidate.startsWith(`CREATE TRIGGER ${name} `));
  if (statement === undefined) throw new Error(`workbook-retained-guard-missing:${name}`);
  return { name, statement };
});
const WORKBOOK_PAYLOAD_CONVERSION_ID = 'workbook-payload-forward-conversion:v1';
const WORKBOOK_PAYLOAD_TABLE = deepFreeze({ statements: [
  `CREATE TABLE workbook_payloads (digest TEXT PRIMARY KEY CHECK(length(digest)=64), payload_json TEXT NOT NULL CHECK(json_valid(payload_json))) STRICT`,
  `CREATE TRIGGER workbook_payloads_immutable BEFORE UPDATE ON workbook_payloads BEGIN SELECT RAISE(ABORT,'workbook-evidence-immutable'); END`,
  `CREATE TRIGGER workbook_payloads_retained BEFORE DELETE ON workbook_payloads WHEN ${PAYLOAD_TABLES.map(({ table }) =>
    `EXISTS(SELECT 1 FROM ${table} WHERE json_extract(payload_json,'$.workbookDigest')=OLD.digest)`).join(' OR ')} BEGIN SELECT RAISE(ABORT,'workbook-payload-referenced'); END`,
] });
export const WORKBOOK_PAYLOAD_MIGRATION = deepFreeze({ version: 38, table: WORKBOOK_PAYLOAD_TABLE, conversionId: WORKBOOK_PAYLOAD_CONVERSION_ID, statements: [
  ...WORKBOOK_PAYLOAD_TABLE.statements,
  ...changeLogTriggers('workbook_payloads'),
  ...RETAINED_UPDATE_GUARDS.map(({ name }) => `DROP TRIGGER ${name}`),
  `SELECT '${WORKBOOK_PAYLOAD_CONVERSION_ID}'`,
  ...RETAINED_UPDATE_GUARDS.map(({ statement }) => statement),
] });
export function migrateWorkbookPayloads(database: DatabaseSync): void {
  for (const { table, schema } of PAYLOAD_TABLES) {
    for (const raw of database.prepare(`SELECT rowid AS row_id,payload_json FROM ${table} ORDER BY rowid`).all()) {
      const row = z.strictObject({ row_id: z.number().int(), payload_json: z.string() }).parse(raw);
      const record = schema.parse(JSON.parse(row.payload_json));
      database.prepare(`UPDATE ${table} SET payload_json=? WHERE rowid=?`).run(payloadJson(database, record), row.row_id);
    }
  }
}
const WORKBOOK_NO_VERSIONS_CONVERSION_ID = 'workbook-current-content:v1';
const UNREFERENCED_WORKBOOK_PAYLOAD = `NOT EXISTS(SELECT 1 FROM workbook_library WHERE json_extract(payload_json,'$.workbookDigest')=workbook_payloads.digest)
  AND NOT EXISTS(SELECT 1 FROM workbook_creations WHERE json_extract(payload_json,'$.workbookDigest')=workbook_payloads.digest)`;
const PAYLOAD_RETENTION_TRIGGER = `CREATE TRIGGER workbook_payloads_retained BEFORE DELETE ON workbook_payloads
    WHEN EXISTS(SELECT 1 FROM workbook_library WHERE json_extract(payload_json,'$.workbookDigest')=OLD.digest)
      OR EXISTS(SELECT 1 FROM workbook_creations WHERE json_extract(payload_json,'$.workbookDigest')=OLD.digest)`;
export const WORKBOOK_NO_VERSIONS_MIGRATION = deepFreeze({ version: WORKBOOK_NO_VERSIONS_SCHEMA_VERSION,
  conversionId: WORKBOOK_NO_VERSIONS_CONVERSION_ID, statements: [
  `ALTER TABLE workbook_library ADD COLUMN sync_context_json TEXT NOT NULL DEFAULT '{"witnesses":[],"captured":false}' CHECK(json_valid(sync_context_json))`,
  'DROP TRIGGER assistant_applied_edits_immutable',
  `SELECT '${WORKBOOK_NO_VERSIONS_CONVERSION_ID}'`,
  ...ASSISTANT_APPLIED_EDITS_STATEMENTS.filter(statement => statement.startsWith('CREATE TRIGGER ')),
  'DROP TRIGGER workbook_library_actions_update',
  `UPDATE workbook_library_actions SET payload_json=json_remove(payload_json,'$.result.selectedVersionId','$.result.versions')`,
  ACTION_UPDATE_GUARD,
  'DROP TRIGGER workbook_payloads_retained',
  'DROP TABLE workbook_library_history',
  'DROP TABLE workbook_library_snapshots',
  `DELETE FROM authority_changes WHERE table_name IN ('workbook_library_history','workbook_library_snapshots')`,
  `${PAYLOAD_RETENTION_TRIGGER}
    BEGIN SELECT RAISE(ABORT,'workbook-payload-referenced'); END`,
  `DELETE FROM workbook_payloads WHERE ${UNREFERENCED_WORKBOOK_PAYLOAD}`,
] });

const WORKBOOK_RUN_VERSIONS_CONVERSION_ID = 'workbook-run-versions:v1';
export const WORKBOOK_RUN_VERSIONS_MIGRATION = deepFreeze({ version: WORKBOOK_RUN_VERSIONS_SCHEMA_VERSION,
  conversionId: WORKBOOK_RUN_VERSIONS_CONVERSION_ID,
  unreferencedPayload: `${UNREFERENCED_WORKBOOK_PAYLOAD}
  AND NOT EXISTS(SELECT 1 FROM workbook_run_versions WHERE json_extract(payload_json,'$.workbookDigest')=workbook_payloads.digest)`, statements: [
  `CREATE TABLE workbook_run_versions (id TEXT PRIMARY KEY, payload_json TEXT NOT NULL CHECK(json_valid(payload_json))) STRICT`,
  `CREATE TRIGGER workbook_run_versions_immutable BEFORE UPDATE ON workbook_run_versions BEGIN SELECT RAISE(ABORT,'workbook-evidence-immutable'); END`,
  `CREATE TRIGGER workbook_run_versions_retained BEFORE DELETE ON workbook_run_versions BEGIN SELECT RAISE(ABORT,'workbook-evidence-immutable'); END`,
  `CREATE TRIGGER workbook_run_versions_no_replace BEFORE INSERT ON workbook_run_versions WHEN EXISTS(SELECT 1 FROM workbook_run_versions WHERE id=NEW.id) BEGIN SELECT RAISE(ABORT,'workbook-evidence-immutable'); END`,
  ...changeLogTriggers('workbook_run_versions'),
  'DROP TRIGGER workbook_payloads_retained',
  `${PAYLOAD_RETENTION_TRIGGER}
      OR EXISTS(SELECT 1 FROM workbook_run_versions WHERE json_extract(payload_json,'$.workbookDigest')=OLD.digest)
    BEGIN SELECT RAISE(ABORT,'workbook-payload-referenced'); END`,
  `SELECT '${WORKBOOK_RUN_VERSIONS_CONVERSION_ID}'`,
] });

export const WORKBOOK_GUARDS_MIGRATION = deepFreeze({ version: 65, upgradeArchive: upgradeArchivedWorkbooks, statements: [
  "CREATE TEMP TABLE workbook_payload_capture AS SELECT digest,payload_json FROM workbook_payloads",
  "CREATE TEMP TABLE workbook_version_capture AS SELECT id,payload_json FROM workbook_run_versions",
  "DROP TABLE workbook_payloads",
  "DROP TABLE workbook_run_versions",
  `${WORKBOOK_PAYLOAD_TABLE.statements[0]}, WITHOUT ROWID`,
  `${WORKBOOK_RUN_VERSIONS_MIGRATION.statements[0]}, WITHOUT ROWID`,
  "INSERT INTO workbook_payloads SELECT digest,payload_json FROM workbook_payload_capture",
  "INSERT INTO workbook_run_versions SELECT id,payload_json FROM workbook_version_capture",
  "DROP TABLE workbook_payload_capture",
  "DROP TABLE workbook_version_capture",
  "CREATE INDEX workbook_run_versions_digest ON workbook_run_versions(json_extract(payload_json,'$.workbookDigest'))",
  WORKBOOK_PAYLOAD_TABLE.statements[1],
  `CREATE TRIGGER workbook_payloads_no_replace BEFORE INSERT ON workbook_payloads
    WHEN EXISTS(SELECT 1 FROM workbook_payloads WHERE digest=NEW.digest AND payload_json IS NOT NEW.payload_json)
    BEGIN SELECT RAISE(ABORT,'workbook-evidence-immutable'); END`,
  ...WORKBOOK_RUN_VERSIONS_MIGRATION.statements.filter(sql => sql.startsWith("CREATE TRIGGER") && !sql.includes("_change_")),
  `CREATE TRIGGER workbook_run_versions_unambiguous BEFORE INSERT ON workbook_run_versions
    WHEN (SELECT count(*) FROM json_each(NEW.payload_json) WHERE key='workbookDigest')<>1
      OR (SELECT count(*) FROM json_each(NEW.payload_json) WHERE key='libraryId')<>1
      OR json_type(NEW.payload_json,'$.workbookDigest') IS NOT 'text'
      OR json_type(NEW.payload_json,'$.libraryId') IS NOT 'text'
    BEGIN SELECT RAISE(ABORT,'workbook-version-ambiguous'); END`,
  ...changeLogTriggers({ workbook: "workbook_payloads" }),
  ...changeLogTriggers({ workbook: "workbook_run_versions" }),
] });

function upgradeArchivedWorkbooks(archive: DatabaseSync): void {
  for (const row of archive.prepare("SELECT digest,payload_json FROM workbook_payloads").iterate()) validateWorkbookPayload(row);
  validateRunWorkbookVersions(archive);
  for (const statement of WORKBOOK_GUARDS_MIGRATION.statements) archive.exec(statement);
}

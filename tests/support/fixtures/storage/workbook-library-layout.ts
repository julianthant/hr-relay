import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { CHANGE_LOG_MIGRATION, changeLogTriggers } from "../../../../src/backend/storage/sqlite/authority-change-log.js";
import { SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { WORKBOOK_LIBRARY_MIGRATION, WORKBOOK_MASTER_MIGRATION, WORKBOOK_LIBRARY_CATALOG_MIGRATION,
  WORKBOOK_LIBRARY_PIN_TAGS_MIGRATION, WORKBOOK_LIBRARY_SYNC_STATUS_MIGRATION, WORKBOOK_PAYLOAD_MIGRATION,
  WORKBOOK_NO_VERSIONS_MIGRATION, WORKBOOK_RUN_VERSIONS_MIGRATION, WORKBOOK_GUARDS_MIGRATION } from "../../../../src/backend/storage/sqlite/workbook-migrations.js";

export function installCurrentWorkbookTables(database: DatabaseSync): void {
  database.exec(CHANGE_LOG_MIGRATION.statements[0]);
  for (const migration of [WORKBOOK_LIBRARY_MIGRATION, WORKBOOK_MASTER_MIGRATION, WORKBOOK_LIBRARY_CATALOG_MIGRATION,
    WORKBOOK_LIBRARY_PIN_TAGS_MIGRATION, WORKBOOK_LIBRARY_SYNC_STATUS_MIGRATION, WORKBOOK_PAYLOAD_MIGRATION.table])
    for (const statement of migration.statements) database.exec(statement);
  for (const statement of [...WORKBOOK_NO_VERSIONS_MIGRATION.statements, ...WORKBOOK_RUN_VERSIONS_MIGRATION.statements, ...WORKBOOK_GUARDS_MIGRATION.statements]) {
    if (!statement.includes("assistant_applied_edits") && !statement.startsWith("DELETE FROM authority_changes")) database.exec(statement);
  }
}

function restorePayloadTable(database: DatabaseSync) {
  database.exec("DROP INDEX commands_target_write_attempt_idx");
  database.exec("CREATE TEMP TABLE previous_payloads AS SELECT * FROM workbook_payloads; DROP TABLE workbook_payloads; DROP TABLE workbook_run_versions");
  database.exec(WORKBOOK_PAYLOAD_MIGRATION.table.statements[0]);
  database.exec("INSERT INTO workbook_payloads SELECT * FROM previous_payloads; DROP TABLE previous_payloads");
  database.exec(WORKBOOK_PAYLOAD_MIGRATION.table.statements[1]);
  for (const statement of changeLogTriggers("workbook_payloads")) database.exec(statement);
}

export function restoreSchema59WorkbookLayout(database: DatabaseSync) {
  const guard = WORKBOOK_NO_VERSIONS_MIGRATION.statements.find(statement => statement.startsWith("CREATE TRIGGER workbook_payloads_retained "));
  assert.ok(guard);
  restorePayloadTable(database);
  database.exec(guard);
}

function stampPredecessorCatalogue(database: DatabaseSync) {
  const condition = "json_type(workbook_library_state.payload_json,'$.versions') IS NULL";
  const statement = `json_set(workbook_library_state.payload_json,'$.selectedVersionId','current','$.versions',json_array(json_object(
    'id','current','snapshotId',printf('%s',json_array(workbook_library.id,'current')),'name','Saved revision '||workbook_library.version,
    'version',workbook_library.version,'savedAt',workbook_library.saved_at,'source','retained')))`;
  database.exec(`INSERT INTO workbook_library_snapshots(id,workbook_id,payload_json)
    SELECT json_array(workbook_library.id,'current'),workbook_library.id,
      json_object('id',printf('%s',json_array(workbook_library.id,'current')),'libraryId',workbook_library.id,'workbookDigest',
        json_extract(workbook_library.payload_json,'$.workbookDigest'))
    FROM workbook_library JOIN workbook_library_state ON workbook_library_state.id=workbook_library.id WHERE ${condition};
    UPDATE workbook_library_state SET payload_json=(SELECT ${statement}
      FROM workbook_library WHERE workbook_library.id=workbook_library_state.id) WHERE ${condition}`);
}

export function restoreWorkbookCatalogue(database: DatabaseSync) {
  stampPredecessorCatalogue(database);
  const guard = WORKBOOK_LIBRARY_PIN_TAGS_MIGRATION.statements.find(statement => statement.startsWith("CREATE TRIGGER workbook_library_actions_update"));
  assert.ok(guard);
  database.exec(`DROP TRIGGER workbook_library_actions_update;
    UPDATE workbook_library_actions SET payload_json=json_set(payload_json,'$.result.selectedVersionId','current',
      '$.result.versions',json((SELECT json_extract(workbook_library_state.payload_json,'$.versions')
        FROM workbook_library_state WHERE workbook_library_state.id=workbook_library_actions.workbook_id)))
    WHERE json_type(payload_json,'$.result.versions') IS NULL;
    ${guard};
    ALTER TABLE workbook_library DROP COLUMN sync_context_json`);
}

export function restoreSchema58WorkbookTables(database: DatabaseSync, reference: DatabaseSync) {
  for (const migration of SQLITE_MIGRATIONS.filter(item => item.version <= 58))
    for (const statement of migration.statements) reference.exec(statement);
  const objects = reference.prepare(`SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL
    AND (tbl_name IN ('workbook_library_history','workbook_library_snapshots') OR name='workbook_payloads_retained')
    ORDER BY CASE WHEN type='table' THEN 0 ELSE 1 END,rowid`).all();
  restorePayloadTable(database);
  for (const { sql } of objects) {
    assert.equal(typeof sql, "string");
    if (typeof sql === "string") database.exec(sql);
  }
  restoreWorkbookCatalogue(database);
}

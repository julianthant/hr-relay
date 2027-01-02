import { restoreSchema58WorkbookTables, restoreWorkbookCatalogue } from "./workbook-library-layout.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, LIST_INDEXES, SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { ASSISTANT_CHAIN_OWNERS, changeLogTriggers } from "../../../../src/backend/storage/sqlite/authority-change-log.js";
import { ASSISTANT_HISTORY_MIGRATION, ASSISTANT_M1_HISTORY_STATEMENTS } from "../../../../src/backend/storage/sqlite/assistant-history.js";
import { ASSISTANT_ATTACHMENTS_MIGRATION, ASSISTANT_ATTACHMENT_LIMIT_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/assistant-attachments.js";
import { ASSISTANT_PROPOSAL_STATEMENTS } from "../../../../src/backend/storage/sqlite/assistant-proposals.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { SavedWorkbookWireSchema } from "../../../../src/models/dashboard/workbooks.js";
import { PredecessorWorkbookSnapshotSchema } from "../../../../src/models/dashboard/workbook-library.js";
import { migrateWorkbookPayloads, WORKBOOK_LIBRARY_SYNC_STATUS_MIGRATION, WORKBOOK_PAYLOAD_MIGRATION,
  WORKBOOK_NO_VERSIONS_MIGRATION, WORKBOOK_RUN_VERSIONS_MIGRATION } from "../../../../src/backend/storage/sqlite/workbook-migrations.js";

const PAYLOAD_TABLES = [["workbook_library", SavedWorkbookWireSchema], ["workbook_creations", SavedWorkbookWireSchema],
  ["workbook_library_history", SavedWorkbookWireSchema], ["workbook_library_snapshots", PredecessorWorkbookSnapshotSchema]] as const;
const RETAINED_GUARDS = WORKBOOK_PAYLOAD_MIGRATION.statements.filter(statement => statement.startsWith("CREATE TRIGGER workbook_") && !statement.startsWith("CREATE TRIGGER workbook_payloads_"));
function withoutRetainedGuards(database: DatabaseSync, work: () => void): void {
  assert.equal(RETAINED_GUARDS.length, 3);
  for (const statement of RETAINED_GUARDS) database.exec(`DROP TRIGGER ${String(/^CREATE TRIGGER (\w+)/u.exec(statement)?.[1])}`);
  work();
  for (const statement of RETAINED_GUARDS) database.exec(statement);
}

export function embedWorkbookPayloads(database: DatabaseSync): void {
  withoutRetainedGuards(database, () => {
    for (const [table, schema] of PAYLOAD_TABLES) {
      for (const raw of database.prepare(`SELECT rowid AS row_id,payload_json FROM ${table}`).all()) {
        const row = z.object({ row_id: z.number(), payload_json: z.string() }).parse(raw);
        const { workbookDigest, ...envelope } = z.looseObject({ workbookDigest: z.string() }).parse(JSON.parse(row.payload_json));
        const workbook = z.object({ payload_json: z.string() }).parse(database.prepare("SELECT payload_json FROM workbook_payloads WHERE digest=?").get(workbookDigest)).payload_json;
        const payload = schema.parse({ ...envelope, workbook: z.json().parse(JSON.parse(workbook)) });
        database.prepare(`UPDATE ${table} SET payload_json=? WHERE rowid=?`).run(JSON.stringify(payload), row.row_id);
      }
    }
  });
  database.exec("DROP TABLE workbook_payloads");
}

function moveWorkbookPayloads(database: DatabaseSync): void {
  for (const statement of WORKBOOK_PAYLOAD_MIGRATION.table.statements) database.exec(statement);
  withoutRetainedGuards(database, () => migrateWorkbookPayloads(database));
}
const hasSyncStatusColumn = (database: DatabaseSync) => database.prepare("SELECT 1 FROM pragma_table_info('workbook_library_state') WHERE name='sync_json'").get() !== undefined;

export function withCurrentWorkbookLayout<T>(database: DatabaseSync, work: () => T): T {
  const addsSyncStatus = !hasSyncStatusColumn(database);
  if (addsSyncStatus) for (const statement of WORKBOOK_LIBRARY_SYNC_STATUS_MIGRATION.statements) database.exec(statement);
  moveWorkbookPayloads(database);
  const carried = WORKBOOK_RUN_VERSIONS_MIGRATION.statements.find(statement => statement.startsWith("CREATE TABLE workbook_run_versions "));
  assert.ok(carried);
  database.exec(`${WORKBOOK_NO_VERSIONS_MIGRATION.statements[0]}; ${carried}`);
  try { return work(); } finally {
    database.exec("DROP TABLE workbook_run_versions");
    restoreWorkbookCatalogue(database);
    embedWorkbookPayloads(database);
    if (addsSyncStatus) dropSchema36WorkbookSyncStatusColumn(database);
  }
}

export function restoreSchema53ActorSources(database: DatabaseSync): void {
  const queued = "FROM timeline_events event WHERE event.run_id=indexed.run_id AND event.kind='run.queued'";
  const actor = `(SELECT event.payload_json->>'$.payload.event.actorId' ${queued} ORDER BY event.cursor LIMIT 1)`;
  database.exec(`UPDATE run_search AS indexed SET
      actor_source_json=(SELECT json_group_array(json(source)) FROM (
        SELECT json_object('kind','queued','event',json(event.payload_json)) AS source ${queued}
        UNION ALL SELECT value FROM json_each(COALESCE(indexed.actor_source_json,'[]')) WHERE value->>'$.kind' NOT IN ('admission','queued'))),
      actor_id=${actor},
      metadata_json=json_set(metadata_json,'$.metadata.actor',json_object('state','available','value',${actor}))
    WHERE EXISTS (SELECT 1 ${queued})`);
}

const SchemaObjectSchema = z.object({ type: z.enum(["table", "index", "trigger"]), sql: z.string() });
let schema56LogObjects: Readonly<{ tables: readonly string[]; objects: readonly string[] }> | undefined;
function schema56LogTableObjects(): Readonly<{ tables: readonly string[]; objects: readonly string[] }> {
  if (schema56LogObjects !== undefined) return schema56LogObjects;
  const reference = new DatabaseSync(":memory:");
  try {
    for (const migration of SQLITE_MIGRATIONS.filter(item => item.version <= 56)) for (const statement of migration.statements) reference.exec(statement);
    const rows = reference.prepare("SELECT type, sql FROM sqlite_schema WHERE tbl_name IN ('timeline_events','debug_events') AND sql IS NOT NULL ORDER BY rowid").all()
      .map(row => SchemaObjectSchema.parse(row));
    schema56LogObjects = { tables: rows.filter(row => row.type === "table").map(row => row.sql), objects: rows.filter(row => row.type !== "table").map(row => row.sql) };
    return schema56LogObjects;
  } finally { reference.close(); }
}

export function removeChatIncarnations(database: DatabaseSync): void {
  database.exec("UPDATE assistant_conversations SET payload_json=json_remove(payload_json,'$.incarnation')");
}

export function restoreSchema65AssistantChats(database: DatabaseSync): void {
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, CURRENT_AUTHORITY_SCHEMA_VERSION);
  removeChatIncarnations(database);
  database.exec("UPDATE database_states SET schema_version=65; PRAGMA user_version=65");
}

export function restoreSchema56LogTables(database: DatabaseSync): void {
  restoreSchema65AssistantChats(database);
  using reference = new DatabaseSync(":memory:");
  restoreSchema58WorkbookTables(database, reference);
  const { tables, objects } = schema56LogTableObjects();
  for (const statement of tables) database.exec(statement);
  database.exec(`INSERT INTO timeline_events SELECT * FROM run_evidence ORDER BY cursor;
    INSERT INTO sqlite_sequence(name,seq) SELECT 'timeline_events',seq FROM sqlite_sequence WHERE name='run_evidence';
    INSERT INTO sqlite_sequence(name,seq) SELECT 'debug_events',seq FROM sqlite_sequence WHERE name='run_evidence';
    UPDATE authority_changes SET table_name='timeline_events' WHERE table_name='run_evidence';
    DROP TABLE run_evidence`);
  for (const statement of objects) database.exec(statement);
  database.exec("UPDATE database_states SET schema_version=56; PRAGMA user_version=56");
}

function restoreSchema54WatchLinks(database: DatabaseSync): void {
  if (database.prepare("PRAGMA user_version").get()?.user_version === CURRENT_AUTHORITY_SCHEMA_VERSION) restoreSchema56LogTables(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 56);
  for (const table of ["assistant_messages", "assistant_run_watches"] as const) {
    database.exec(`DROP TRIGGER ${table}_change_update`);
    database.exec(changeLogTriggers(table)[1]);
  }
  database.exec("UPDATE database_states SET schema_version=54; PRAGMA user_version=54");
}

export function restoreSchema52RunWatches(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 56) restoreSchema54WatchLinks(database);
  if (database.prepare("PRAGMA user_version").get()?.user_version === 54) {
    restoreSchema53ActorSources(database);
    database.exec("DROP TABLE run_state_facts; UPDATE database_states SET schema_version=53; PRAGMA user_version=53");
  }
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 53);
  assert.equal(database.prepare("SELECT count(*) AS count FROM assistant_run_watches").get()?.count, 0);
  database.exec(`DROP TRIGGER assistant_run_watches_observe; DROP TABLE assistant_run_watches;
    UPDATE database_states SET schema_version=52; PRAGMA user_version=52`);
}

export function restoreSchema51AssistantAttachments(database: DatabaseSync): void {
  const version = database.prepare("PRAGMA user_version").get()?.user_version;
  if (Number(version) >= 53) restoreSchema52RunWatches(database);
  const [create, ...objects] = ASSISTANT_ATTACHMENTS_MIGRATION.statements;
  assert.ok(create);
  assert.equal(database.prepare("SELECT count(*) AS count FROM assistant_attachments WHERE ordinal > 4").get()?.count, 0);
  database.exec(`ALTER TABLE assistant_attachments RENAME TO assistant_attachments_current;
    ${create}; INSERT INTO assistant_attachments SELECT * FROM assistant_attachments_current;
    DROP TABLE assistant_attachments_current`);
  for (const statement of [...objects, `CREATE INDEX attachments_conversation_idx ON ${LIST_INDEXES.attachments_conversation_idx.on}`,
    ...changeLogTriggers("assistant_attachments")]) database.exec(statement);
  database.exec("UPDATE database_states SET schema_version=51; PRAGMA user_version=51");
}

export function restoreSchema50AssistantExecution(database: DatabaseSync): void {
  const version = database.prepare("PRAGMA user_version").get()?.user_version;
  if (Number(version) >= ASSISTANT_ATTACHMENT_LIMIT_SCHEMA_VERSION) restoreSchema51AssistantAttachments(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 51);
  assert.equal(database.prepare("SELECT count(*) AS count FROM assistant_chain_steps WHERE operation_json IS NOT NULL OR events_json<>'[]'").get()?.count, 0);
  assert.equal(database.prepare("SELECT count(*) AS count FROM assistant_proposals WHERE json_type(snapshot_json,'$.chainSteps') IS NOT NULL").get()?.count, 0);
  database.exec(`DROP TRIGGER assistant_chain_operation_immutable; DROP TRIGGER assistant_chain_events_append_only;
    DROP INDEX assistant_chains_updated_idx; DROP INDEX assistant_chains_latest_idx;
    ALTER TABLE assistant_chains DROP COLUMN updated_at;
    ALTER TABLE assistant_chain_steps DROP COLUMN operation_json;
    ALTER TABLE assistant_chain_steps DROP COLUMN events_json;
    ALTER TABLE assistant_proposal_rows RENAME TO assistant_proposal_rows_prior;
    DROP TRIGGER assistant_proposal_rows_change_delete;
    DROP TRIGGER assistant_proposal_rows_settle_once;`);
  for (const statement of ASSISTANT_PROPOSAL_STATEMENTS.filter(statement =>
    statement.startsWith("CREATE TABLE assistant_proposal_rows ") || statement.startsWith("CREATE TRIGGER assistant_proposal_rows_settle_once ")))
    database.exec(statement);
  database.exec("INSERT INTO assistant_proposal_rows SELECT * FROM assistant_proposal_rows_prior; DROP TABLE assistant_proposal_rows_prior");
  for (const statement of changeLogTriggers("assistant_proposal_rows")) database.exec(statement);
  database.exec("UPDATE database_states SET schema_version=50; PRAGMA user_version=50");
}

export function restoreSchema49AssistantChains(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 51) restoreSchema50AssistantExecution(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 50);
  for (const table of ["assistant_chain_steps", "assistant_chains"]) {
    assert.equal(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count, 0);
    database.exec(`DROP TABLE ${table}`);
  }
  for (const [table] of ASSISTANT_CHAIN_OWNERS) {
    database.exec(`DROP TRIGGER ${table}_change_update`);
    database.exec(changeLogTriggers(table)[1]);
  }
  database.exec("UPDATE database_states SET schema_version=49; PRAGMA user_version=49");
}

export function restoreSchema46AssistantEdits(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 50) restoreSchema49AssistantChains(database);
  if (database.prepare("PRAGMA user_version").get()?.user_version === 49) {
    database.exec("DROP INDEX write_intents_activity_confirmed_idx; UPDATE database_states SET schema_version=48; PRAGMA user_version=48");
  }
  if (database.prepare("PRAGMA user_version").get()?.user_version === 48) {
    database.exec("UPDATE database_states SET schema_version=47; PRAGMA user_version=47");
  }
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 47);
  assert.equal(database.prepare("SELECT count(*) AS count FROM assistant_applied_edits").get()?.count, 0);
  database.exec("DROP TABLE assistant_applied_edits; UPDATE database_states SET schema_version=46; PRAGMA user_version=46");
}

export function dropRunSearchFts(database: DatabaseSync): void {
  database.exec(`DROP TRIGGER run_search_fts_insert; DROP TRIGGER run_search_fts_delete; DROP TRIGGER run_search_fts_update;
    DROP TABLE run_search_fts`);
}

export function inventoryRowOrder(table: string): string {
  if (table === "workbook_payloads") return "digest";
  if (table === "workbook_run_versions") return "id";
  if (table === "run_search_fts_idx") return "segid,term";
  if (table === "run_search_fts_config") return "k";
  return "rowid";
}

export function restoreSchema45RunSearch(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 47) restoreSchema46AssistantEdits(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 46);
  dropRunSearchFts(database);
  database.exec("UPDATE database_states SET schema_version=45; PRAGMA user_version=45");
}

function restoreSchema43AssistantPayloads(database: DatabaseSync): void {
  const current = database.prepare("PRAGMA user_version").get()?.user_version;
  if (typeof current === "number" && current >= 46) restoreSchema45RunSearch(database);
  const version = database.prepare("PRAGMA user_version").get()?.user_version;
  assert.ok(version === 44 || version === 45);
  database.exec(`DROP TRIGGER assistant_messages_settle_only;
    UPDATE assistant_messages SET payload_json=json_object('text',COALESCE(json_extract(payload_json,'$.parts[0].runs[0].text'),''))
      WHERE json_extract(payload_json,'$.recording.kind')='unrecorded';
    ${ASSISTANT_M1_HISTORY_STATEMENTS[1]}; UPDATE database_states SET schema_version=43; PRAGMA user_version=43`);
}

export function restoreSchema42AssistantStorage(database: DatabaseSync): void {
  const version = database.prepare("PRAGMA user_version").get()?.user_version;
  if (typeof version === "number" && version >= 44) restoreSchema43AssistantPayloads(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 43);
  for (const table of ["assistant_session_claims", "assistant_proposal_rows", "assistant_proposals"]) {
    assert.equal(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count, 0);
    database.exec(`DROP TABLE ${table}`);
  }
  const trigger = ASSISTANT_HISTORY_MIGRATION.statements.find(statement => statement.startsWith("CREATE TRIGGER assistant_messages_settle_only"));
  assert.ok(trigger);
  database.exec(`DROP TRIGGER assistant_messages_settle_only;
    UPDATE assistant_messages SET payload_json=json_object('text',COALESCE(json_extract(payload_json,'$.parts[0].runs[0].text'),'')) WHERE json_type(payload_json,'$.recording') IS NOT NULL;
    ${trigger}; UPDATE database_states SET schema_version=42; PRAGMA user_version=42`);
}

export function restoreSchema40OcrSearchTerms(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 43) restoreSchema42AssistantStorage(database);
  const version = database.prepare("PRAGMA user_version").get()?.user_version;
  assert.ok(version === 41 || version === 42);
  database.exec("ALTER TABLE run_search DROP COLUMN ocr_subject_terms; UPDATE database_states SET schema_version=40; PRAGMA user_version=40");
}

export function restoreSchema39ListIndexes(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 41) restoreSchema40OcrSearchTerms(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 40);
  dropListIndexObjects(database);
  database.exec("UPDATE database_states SET schema_version=39; PRAGMA user_version=39");
}

export function dropListIndexObjects(database: DatabaseSync): void {
  for (const name of Object.keys(LIST_INDEXES)) database.exec(`DROP INDEX ${name}`);
  database.exec("ALTER TABLE delegation_dependencies DROP COLUMN parent_run_id");
}

export function restoreSchema38DebugEvents(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 40) restoreSchema39ListIndexes(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 39);
  database.exec(`CREATE TEMP TABLE debug_capture AS SELECT row_number() OVER (ORDER BY cursor)
      + COALESCE((SELECT seq FROM sqlite_sequence WHERE name='timeline_events'),0) AS timeline_cursor, * FROM debug_events;
    INSERT INTO timeline_events(cursor,id,workflow,run_id,worker_id,kind,occurred_at,recorded_at,retention_date,retention_class,payload_json)
      SELECT timeline_cursor,id,workflow,run_id,worker_id,'debug',occurred_at,recorded_at,retention_date,
        CASE pinned WHEN 1 THEN 'protected' ELSE 'ordinary' END,json_set(payload_json,'$.cursor',timeline_cursor) FROM debug_capture ORDER BY cursor;
    DROP TABLE debug_capture;
    DROP TABLE debug_events;
    UPDATE database_states SET schema_version=38;
    PRAGMA user_version=38`);
}

export function restoreSchema37WorkbookPayloads(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 39) restoreSchema38DebugEvents(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 38);
  embedWorkbookPayloads(database);
  database.exec(`DROP INDEX runs_workflow_day_idx;
    DROP INDEX runs_nonterminal_idx;
    DROP INDEX runs_queued_idx;
    CREATE INDEX runs_queued_idx ON runs(created_at,id) WHERE state='queued';
    UPDATE database_states SET schema_version=37;
    PRAGMA user_version=37`);
}

export function dropSchema36WorkbookSyncStatusColumn(database: DatabaseSync): void {
  database.exec("ALTER TABLE workbook_library_state DROP COLUMN sync_json");
}

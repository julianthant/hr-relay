import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { COMMAND_ROW_STATE_MIGRATION, CURRENT_AUTHORITY_SCHEMA_VERSION, SCHEMA_37_QUERY_INDEXES, SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { CHANGE_LOG_OBJECTS } from "../../../../src/backend/storage/sqlite/authority-change-log.js";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { predecessorRunRecordFromRow, runRecordColumns } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { PredecessorRunRecordSchema, type PredecessorRunRecord } from "../../../../src/models/run/record.js";

import { restoreSchema56LogTables, dropRunSearchFts, restoreSchema37WorkbookPayloads, dropSchema36WorkbookSyncStatusColumn, restoreSchema53ActorSources, embedWorkbookPayloads, dropListIndexObjects } from "./historical-recent-schema.js";

export {
  moveWorkbookPayloads,
  withCurrentWorkbookLayout,
  restoreSchema56LogTables,
  restoreSchema54WatchLinks,
  restoreSchema52RunWatches,
  restoreSchema51AssistantAttachments,
  restoreSchema50AssistantExecution,
  restoreSchema49AssistantChains,
  restoreSchema46AssistantEdits,
  dropRunSearchFts,
  inventoryRowOrder,
  restoreSchema45RunSearch,
  restoreSchema43AssistantPayloads,
  restoreSchema42AssistantStorage,
  restoreSchema40OcrSearchTerms,
  restoreSchema39ListIndexes,
  restoreSchema38DebugEvents,
  restoreSchema37WorkbookPayloads,
  dropSchema36WorkbookSyncStatusColumn,
} from "./historical-recent-schema.js";

function restoreSchema32CommandTable(database: DatabaseSync): void {
  const table = /CREATE TABLE commands \([^;]+?\) STRICT/u.exec(SQLITE_MIGRATIONS[0].statements.join("\n"))?.[0];
  assert.ok(table);
  const owned = COMMAND_ROW_STATE_MIGRATION.statements.filter(statement => /^CREATE (?:INDEX|TRIGGER) /u.test(statement));
  database.exec(`PRAGMA defer_foreign_keys=ON; CREATE TEMP TABLE commands_capture AS SELECT * FROM commands; DROP TABLE commands; ${table};
    INSERT INTO commands SELECT * FROM commands_capture; DROP TABLE commands_capture;
    UPDATE commands SET state='refused' WHERE state='uncertain' AND json_extract(outcome_json,'$.result.code')='bulk-child-errored'`);
  for (const statement of owned) database.exec(statement);
}
export function restoreSchema36QueryIndexes(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 38) restoreSchema37WorkbookPayloads(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 37);
  const replay = SQLITE_MIGRATIONS[0].statements.join("\n").match(/CREATE INDEX checkpoints_replay_idx [^;]+/u)?.[0];
  assert.ok(replay);
  for (const name of Object.keys(SCHEMA_37_QUERY_INDEXES)) database.exec(`DROP INDEX ${name}`);
  database.exec(`${replay}; UPDATE database_states SET schema_version=36; PRAGMA user_version=36`);
}

export function removeSchema36WorkbookSyncStatus(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 37) restoreSchema36QueryIndexes(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 36);
  dropSchema36WorkbookSyncStatusColumn(database);
  database.exec("UPDATE database_states SET schema_version=35; PRAGMA user_version=35");
}

export function regressSchema35SendShortcut(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 36) removeSchema36WorkbookSyncStatus(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 35);
  database.exec("UPDATE database_states SET schema_version=34; PRAGMA user_version=34");
}

export function regressSchema34FailureNotes(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 35) regressSchema35SendShortcut(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 34);
  database.exec("UPDATE database_states SET schema_version=33; PRAGMA user_version=33");
}

export function restoreSchema32CommandRows(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 34) regressSchema34FailureNotes(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 33);
  const nested = database.isTransaction;
  if (!nested) database.exec("BEGIN");
  restoreSchema32CommandTable(database);
  database.exec("UPDATE database_states SET schema_version=32; PRAGMA user_version=32");
  if (!nested) database.exec("COMMIT");
}

export function removeSchema31ChangeLog(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 33) restoreSchema32CommandRows(database);
  if (database.prepare("PRAGMA user_version").get()?.user_version === 32) database.exec("UPDATE database_states SET schema_version=31; PRAGMA user_version=31");
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 31);
  const objects = z.array(z.object({ type: z.string(), name: z.string() })).parse(database.prepare("SELECT type,name FROM sqlite_schema").all())
    .filter(({ name }) => CHANGE_LOG_OBJECTS.includes(name));
  for (const type of ["trigger", "index", "table"]) for (const object of objects) if (object.type === type) database.exec(`DROP ${type} ${object.name}`);
  database.exec("DELETE FROM sqlite_sequence WHERE name='authority_changes'; UPDATE database_states SET schema_version=30; PRAGMA user_version=30");
}

export function removeSchema30WorkbookPinTags(database: DatabaseSync): void {
  const guard = SQLITE_MIGRATIONS.find(migration => migration.version === 30)?.statements
    .find(statement => statement.startsWith("CREATE TRIGGER workbook_library_actions_update"));
  assert.ok(guard);
  database.exec(`DROP TRIGGER workbook_library_actions_update;
    UPDATE workbook_library_state SET payload_json=json_remove(payload_json,'$.pinned','$.tags');
    UPDATE workbook_library_actions SET payload_json=json_remove(payload_json,'$.result.pinned','$.result.tags');
    ${guard}`);
}

export function restoreSchema29WorkbookPinTags(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 31) removeSchema31ChangeLog(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 30);
  removeSchema30WorkbookPinTags(database);
  database.exec("UPDATE database_states SET schema_version=29; PRAGMA user_version=29");
}

export function restoreSchema28AssistantGrants(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 30) restoreSchema29WorkbookPinTags(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 29);
  const ddl = SQLITE_MIGRATIONS.find(migration => migration.version === 8)?.statements.join("\n");
  const table = ddl?.match(/CREATE TABLE assistant_grants \([\s\S]*?\n\) STRICT;/u)?.[0], trigger = ddl?.match(/CREATE TRIGGER assistant_grants_revision[\s\S]*?END;/u)?.[0];
  assert.ok(table && trigger);
  database.exec(`${table}\n${trigger}`);
  database.exec("UPDATE database_states SET schema_version=28; PRAGMA user_version=28");
}

export function removeEmptySchema28Attachments(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 29) restoreSchema28AssistantGrants(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 28);
  assert.equal(database.prepare("SELECT count(*) AS count FROM assistant_attachments").get()?.count, 0);
  database.exec("DROP TABLE assistant_attachments");
  database.exec("UPDATE database_states SET schema_version=27; PRAGMA user_version=27");
}

export function regressSchema27EffortScale(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 28) removeEmptySchema28Attachments(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 27);
  database.exec("UPDATE database_states SET schema_version=26; PRAGMA user_version=26");
}

export function removeEmptySchema26AssistantHistory(database: DatabaseSync): void {
  if (Number(database.prepare("PRAGMA user_version").get()?.user_version) >= 27) regressSchema27EffortScale(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 26);
  for (const table of ["assistant_messages", "assistant_conversations"]) assert.equal(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count, 0);
  database.exec("DROP TABLE assistant_messages; DROP TABLE assistant_conversations");
  database.exec("UPDATE database_states SET schema_version=25; PRAGMA user_version=25");
}

export function restoreSchema22WorkerCustodyFixture(database: DatabaseSync): void {
  restoreSchema56LogTables(database);
  restoreSchema53ActorSources(database);
  dropRunSearchFts(database);
  database.exec("ALTER TABLE run_search DROP COLUMN ocr_subject_terms; UPDATE runs SET lifecycle_json=json_remove(lifecycle_json,'$.pause.origin') WHERE pause_state IS NOT NULL");
  dropListIndexObjects(database);
  embedWorkbookPayloads(database);
  dropSchema36WorkbookSyncStatusColumn(database);
  removeSchema30WorkbookPinTags(database);
  restoreSchema32CommandTable(database);
  database.exec("PRAGMA defer_foreign_keys=ON");
  const slots = z.array(z.object({ id: z.string(), workflow: z.string(), ordinal: z.number(), pool_index: z.number(), retired_at: z.string().nullable(),
    created_at: z.string(), updated_at: z.string() })).parse(database.prepare("SELECT * FROM worker_slots ORDER BY ordinal").all());
  const reference = new DatabaseSync(":memory:");
  const objects = (source: DatabaseSync) => new Map(source.prepare("SELECT type,name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all()
    .map(row => [`${String(row.type)}:${String(row.name)}`, { type: String(row.type), name: String(row.name), sql: String(row.sql) }]));
  let prior: ReturnType<typeof objects>;
  try {
    for (const migration of SQLITE_MIGRATIONS.filter(item => item.version <= 22)) for (const statement of migration.statements) reference.exec(statement);
    prior = objects(reference);
  } finally { reference.close(); }
  const current = objects(database);
  const changed = (key: string) => current.get(key)?.sql !== prior.get(key)?.sql;
  for (const [key, object] of [...current].reverse()) if (changed(key) && object.type === "table") database.exec(`DROP TABLE ${object.name}`);
  for (const [key, object] of objects(database)) if (changed(key)) database.exec(`DROP ${object.type.toUpperCase()} ${object.name}`);
  for (const type of ["table", "index", "trigger"]) {
    for (const [key, object] of prior) if (object.type === type && !objects(database).has(key)) database.exec(object.sql);
  }
  for (const slot of slots) {
    const row = { workerId: slot.id, workflow: slot.workflow, ordinal: slot.ordinal, poolIndex: slot.pool_index, membershipRevision: 1, phase: "idle",
      retiredAt: slot.retired_at, retirementCommandId: null, reservationCommandId: null, createdAt: slot.created_at, updatedAt: slot.updated_at };
    database.prepare("INSERT INTO worker_slots(id,workflow,ordinal,membership_revision,phase,retired_at,retirement_command_id,reservation_command_id,payload_json,created_at,updated_at) VALUES(?,?,?,1,'idle',?,NULL,NULL,?,?,?)")
      .run(row.workerId, row.workflow, row.ordinal, row.retiredAt, canonicalJsonStringify(row), row.createdAt, row.updatedAt);
  }
}

export function restoreSchema23WorkerCustodyFixture(database: DatabaseSync): void {
  restoreSchema22WorkerCustodyFixture(database);
  for (const statement of SQLITE_MIGRATIONS.find(migration => migration.version === 23)?.statements ?? []) database.exec(statement);
}

export function restoreSchema20CompletionFixture(database: DatabaseSync): void {
  assert.ok([CURRENT_AUTHORITY_SCHEMA_VERSION, 56].includes(Number(database.prepare("PRAGMA user_version").get()?.user_version)));
  database.exec("DROP TABLE IF EXISTS workflow_workbook_selections");
  if (database.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='worker_leases'").get() === undefined) restoreSchema22WorkerCustodyFixture(database);
  const trigger = SQLITE_MIGRATIONS.find(migration => migration.version === 20)?.statements
    .find(statement => statement.startsWith("CREATE TRIGGER runs_completion_immutable"));
  assert.ok(trigger);
  database.exec(`DROP INDEX IF EXISTS timeline_worker_claim_idx; DROP TRIGGER runs_completion_immutable; ${trigger}`);
  database.exec("UPDATE database_states SET schema_version=20; PRAGMA user_version=20");
}

export function restoreSchema19RunSettlementFixture(database: DatabaseSync): void {
  if (database.prepare("PRAGMA user_version").get()?.user_version !== 20) restoreSchema20CompletionFixture(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 20);
  assert.equal(database.prepare("SELECT count(*) AS count FROM (SELECT run_id FROM run_results GROUP BY run_id HAVING count(*)>1)").get()?.count, 0);
  database.exec("DROP TRIGGER runs_completion_immutable");
  for (const table of ["run_receipts", "run_results"]) for (const suffix of ["no_replace", "immutable", "owner_delete"]) database.exec(`DROP TRIGGER ${table}_${suffix}`);
  database.exec("ALTER TABLE run_receipts RENAME TO fixture_run_receipts; ALTER TABLE run_results RENAME TO fixture_run_results");
  const baseline = SQLITE_MIGRATIONS[0].statements[0];
  for (const table of ["run_results", "run_receipts"]) {
    const definition = baseline.match(new RegExp(`CREATE TABLE ${table} \\([\\s\\S]*?\\) STRICT;`))?.[0];
    assert.ok(definition);
    database.exec(definition);
  }
  database.exec(`INSERT INTO run_results SELECT run_id,workflow,attempt,result_digest,payload_json,created_at FROM fixture_run_results;
    INSERT INTO run_receipts SELECT id,run_id,workflow,attempt,result,confidence,failure_id,payload_json,created_at FROM fixture_run_receipts;
    DROP TABLE fixture_run_receipts; DROP TABLE fixture_run_results`);
  for (const table of ["run_results", "run_receipts"]) for (const suffix of ["no_replace", "immutable", "owner_delete"]) {
    const definition = baseline.match(new RegExp(`CREATE TRIGGER ${table}_${suffix}[\\s\\S]*?END;`))?.[0];
    assert.ok(definition);
    database.exec(definition);
  }
  const completionTrigger = baseline.match(/CREATE TRIGGER runs_completion_immutable[\s\S]*?END;/)?.[0];
  assert.ok(completionTrigger);
  database.exec(completionTrigger);
  database.exec("UPDATE database_states SET schema_version=19; PRAGMA user_version=19");
}

export function restoreSchema18WorkbookReferenceFixture(database: DatabaseSync): void {
  restoreSchema19RunSettlementFixture(database);
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 19);
  assert.equal(database.prepare("SELECT schema_version FROM database_states WHERE id=1").get()?.schema_version, 19);
  assert.equal(database.prepare("UPDATE database_states SET schema_version=18 WHERE id=1").run().changes, 1);
  database.exec("PRAGMA user_version=18");
}

export function removeEmptySchema18WorkbookCatalog(database: DatabaseSync): void {
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 18);
  for (const table of ["workbook_library_actions", "workbook_library_snapshots", "workbook_library_state"]) {
    assert.equal(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count, 0);
  }
  for (const table of ["workbook_library_actions", "workbook_library_snapshots", "workbook_library_state"]) database.exec(`DROP TABLE ${table}`);
  database.exec("UPDATE database_states SET schema_version=17; PRAGMA user_version=17");
}

export function removeEmptySchema17OcrReview(database: DatabaseSync): void {
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 17);
  for (const table of ["ocr_approved_snapshots", "ocr_review_revisions", "ocr_source_uploads"]) {
    assert.equal(database.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count, 0);
  }
  for (const table of ["ocr_approved_snapshots", "ocr_review_revisions", "ocr_source_uploads"]) database.exec(`DROP TABLE ${table}`);
  database.exec("UPDATE database_states SET schema_version=16; PRAGMA user_version=16");
}

export function removeSchema15RunPause(database: DatabaseSync): void {
  assert.equal(database.prepare("PRAGMA user_version").get()?.user_version, 15);
  assert.equal(database.prepare("SELECT count(*) AS count FROM runs WHERE json_type(lifecycle_json,'$.pause') IS NOT NULL").get()?.count, 0);
  database.exec("DROP TRIGGER run_pause_insert; DROP TRIGGER run_pause_update; ALTER TABLE runs DROP COLUMN pause_state");
}

export function removeEmptyExclusiveSessionLeaseFixture(database: DatabaseSync): void {
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM exclusive_session_leases").get()?.count, 0);
  database.exec("DROP TABLE exclusive_session_leases");
}

export function readNative6RunRecord(database: DatabaseSync, input: unknown): PredecessorRunRecord {
  inspectNativeAuthority(database, 6);
  const row = z.record(z.string(), z.union([z.string(), z.number(), z.null()])).parse(input);
  assert.equal(Object.hasOwn(row, "pause_state"), false);
  return predecessorRunRecordFromRow({ ...row, pause_state: null });
}

export function updateNative6RunFixture(database: DatabaseSync, record: PredecessorRunRecord): void {
  inspectNativeAuthority(database, 6);
  assert.equal(Object.hasOwn(record, "pause"), false);
  const entries = Object.entries(runRecordColumns(record, PredecessorRunRecordSchema)).filter(([key]) => key !== "id" && key !== "pause_state");
  const changes = Number(database.prepare(`UPDATE runs SET ${entries.map(([key]) => `${key} = ?`).join(",")} WHERE id = ? AND version = ?`)
    .run(...entries.map(([, value]) => value), record.envelope.runId, record.version - 1).changes);
  assert.equal(changes, 1, "native6 fixture run-version-fence-lost");
}

export function assertUpgradedRunSettlementRows(table: "run_results" | "run_receipts", actual: readonly Record<string, unknown>[],
  prior: Readonly<Record<string, readonly Record<string, unknown>[]>>): void {
  const versionFor = (runId: unknown) => {
    const row = prior.runs?.find(run => run.id === runId), result = prior.run_results?.find(result => result.run_id === runId);
    assert.ok(row && result);
    const context = z.record(z.string(),z.unknown()).parse(JSON.parse(z.string().parse(row.lifecycle_json)));
    const payload = z.record(z.string(),z.unknown()).parse(JSON.parse(z.string().parse(result.payload_json)));
    const completion = context.completion === undefined ? undefined : z.object({ expectedVersion: z.number() }).parse(context.completion);
    return z.number().int().positive().parse(completion === undefined
      ? z.object({ result: z.object({ value: z.object({ appliedVersion: z.number() }) }) }).parse(payload).result.value.appliedVersion
      : completion.expectedVersion + 1);
  };
  const expected = (prior[table] ?? []).map(row => {
    const version = versionFor(row.run_id);
    if (table === "run_receipts") return { ...row, settlement_version: version };
    const owner = prior.runs?.find(run => run.id === row.run_id); assert.ok(owner);
    const context = z.record(z.string(),z.unknown()).parse(JSON.parse(z.string().parse(owner.lifecycle_json)));
    const terminal = { ...context, envelope: z.record(z.string(),z.unknown()).parse(JSON.parse(z.string().parse(owner.envelope_json))), version, updatedAt: row.created_at };
    return { ...row, id: `${String(row.run_id)}:${version}`, settlement_version: version, terminal_run_json: canonicalJsonStringify(terminal) };
  });
  const canonical = actual.map(row => table === "run_results"
    ? { ...row, terminal_run_json: canonicalJsonStringify(JSON.parse(z.string().parse(row.terminal_run_json))) } : { ...row });
  assert.deepEqual(canonical, expected);
}

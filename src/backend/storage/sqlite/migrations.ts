import { ASSISTANT_FULL_ACCESS_CONVERSION_MARKER, ASSISTANT_SHORTCUT_CONVERSION_MARKER, PANEL_MODE_RETIREMENT_CONVERSION_MARKER, PERSON_PREFERENCES_CONVERSION_MARKER, RUNS_NOTIFICATIONS_CONVERSION_MARKER, SEND_SHORTCUT_CONVERSION_MARKER } from "./settings-record-conversion.js";
import { createHash } from "node:crypto";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { EXCLUSIVE_SESSION_LEASE_MIGRATION } from "./exclusive-session-leases.js";
import { ASSISTANT_HISTORY_MIGRATION, ASSISTANT_HISTORY_PAYLOAD_CONVERSION_STATEMENTS, ASSISTANT_M1_HISTORY_STATEMENTS } from "./assistant-history.js";
import { ASSISTANT_CHAIN_PROPOSAL_STATEMENTS, ASSISTANT_PROPOSAL_STATEMENTS } from "./assistant-proposals.js";
import { ASSISTANT_EFFORT_SCALE_MIGRATION } from "./assistant-effort-migration.js";
import { FAILURE_NOTE_REMOVAL_MIGRATION } from "./failure-note-removal-migration.js";
import { ASSISTANT_ATTACHMENTS_MIGRATION, ASSISTANT_ATTACHMENT_LIMIT_SCHEMA_VERSION, ASSISTANT_ATTACHMENT_LIMIT_STATEMENTS } from "./assistant-attachments.js";
import { ASSISTANT_GRANT_RETIREMENT_MIGRATION, RETIRED_ASSISTANT_GRANT_TABLE } from "./assistant-grant-retirement.js";
import { ASSISTANT_CHAIN_OWNER_UPDATE_STATEMENTS, CHANGE_LOG_MIGRATION, WATCH_LINK_CAPTURE_SCHEMA_VERSION, WATCH_LINK_UPDATE_STATEMENTS, changeLogTriggers } from "./authority-change-log.js";
import { RUN_SEARCH_FTS_MIGRATION } from "./run-search-fts.js";
import { DEBUG_EVENTS_MIGRATION, RUN_EVIDENCE_SQL } from "./timeline-repository.js";
import { OCR_REVIEW_MIGRATION } from "./ocr-review.js";
import { WORKBOOK_LIBRARY_MIGRATION, WORKBOOK_MASTER_MIGRATION, WORKBOOK_LIBRARY_CATALOG_MIGRATION, WORKBOOK_LIBRARY_PIN_TAGS_MIGRATION,
  WORKBOOK_LIBRARY_SYNC_STATUS_MIGRATION, WORKBOOK_PAYLOAD_MIGRATION, WORKBOOK_VERSION_NAMES_MIGRATION, WORKBOOK_NO_VERSIONS_MIGRATION, WORKBOOK_RUN_VERSIONS_MIGRATION,
  WORKBOOK_GUARDS_MIGRATION } from "./workbook-migrations.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { HISTORICAL_WORKBOOK_SCHEMA_HASHES } from "../../../models/dashboard/workbooks-historical.js";
import { ASSISTANT_APPLIED_EDITS_STATEMENTS, ASSISTANT_APPLIED_EDITS_TABLE } from "./assistant-applied-edits.js";
import { ASSISTANT_CHAIN_EXECUTION_MIGRATION, ASSISTANT_CHAIN_SCHEMA_VERSION, ASSISTANT_CHAIN_STATEMENTS } from "./assistant-chains.js";
import { ASSISTANT_RUN_WATCH_SEED_ID, ASSISTANT_RUN_WATCHES_SCHEMA_VERSION, ASSISTANT_RUN_WATCHES_STATEMENTS, ASSISTANT_RUN_WATCHES_TABLE } from "./assistant-run-watches.js";
import { RUN_STATE_FACTS_SCHEMA_VERSION } from "./run-state-facts.js";
import { ASSISTANT_CHAIN_TABLES, ASSISTANT_PHASE_ONE_TABLES, AUTHORITY_DERIVED_TABLES, AUTHORITY_TABLE_REGISTRY, AuthorityTableNameSchema, type AuthorityTableName, type TableName, type TableSpec, RETIRED_WORKBOOK_TABLES } from "../../../models/config/authority.js";
import {
  ASSISTANT_SHORTCUT_SCHEMA_VERSION,
  QUEUE_FACTS_SCHEMA_VERSION,
  SAVE_DECISION_INDEX_SCHEMA_VERSION,
  CURRENT_AUTHORITY_SCHEMA_VERSION,
  INTEGRITY_CHECK_NOTICE_SCHEMA_VERSION,
  OPENABLE_AUTHORITY_SCHEMA_VERSIONS as openableAuthoritySchemaVersions,
  UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS as upgradeableAuthoritySchemaVersions,
  isSupportedStoppedAuthoritySchemaVersion,
  isUpgradeableAuthoritySchemaVersion,
  LOG_DATABASE_CUTOVER_AUTHORITY_SCHEMA_VERSION,
  RUN_PAUSE_ORIGIN_SCHEMA_VERSION,
  type OpenableAuthoritySchemaVersion,
} from "../../../models/config/authority-schema-versions.js";

export {
  AUTHORITY_APPLICATION_ID,
  BOUND_AUTHORITY_SCHEMA_VERSIONS,
  CURRENT_AUTHORITY_SCHEMA_VERSION,
  MAINTENANCE_AUTHORITY_SCHEMA_VERSIONS,
  RECOGNIZED_AUTHORITY_SCHEMA_VERSIONS,
  RUN_PAUSE_ORIGIN_SCHEMA_VERSION,
  UNBOUND_PREDECESSOR_AUTHORITY_SCHEMA_VERSIONS,
  isCurrentAuthoritySchemaVersion,
  isOpenableAuthoritySchemaVersion,
  isSupportedStoppedAuthoritySchemaVersion,
  isUpgradeableAuthoritySchemaVersion,
} from "../../../models/config/authority-schema-versions.js";
export const UPGRADEABLE_AUTHORITY_SCHEMA_VERSIONS: readonly number[] = upgradeableAuthoritySchemaVersions;
export const RUN_PAUSE_ORIGIN_BACKFILL_SQL = `UPDATE runs SET lifecycle_json=json_insert(lifecycle_json,'$.pause.origin','operator') WHERE pause_state IS NOT NULL;
  UPDATE run_results SET terminal_run_json=json_insert(terminal_run_json,'$.pause.origin','operator') WHERE json_type(terminal_run_json,'$.pause')='object'`;
export const INTEGRITY_CHECK_NOTICES_DELETE_SQL = "DELETE FROM notifications WHERE EXISTS (SELECT 1 FROM json_each(publications_json) item WHERE json_extract(item.value,'$.event.concern')='integrity-check')";
const RUN_RESULTS_IMMUTABLE_SQL = "CREATE TRIGGER run_results_immutable BEFORE UPDATE ON run_results BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END";
export const OPENABLE_AUTHORITY_SCHEMA_VERSIONS: readonly number[] = openableAuthoritySchemaVersions;
export const BUILD_ID_ENVELOPE_SCHEMA_VERSION = 22;
export const OCR_SEARCH_TERMS_SCHEMA_VERSION = 41;
export const ASSISTANT_PHASE_ONE_SCHEMA_VERSION = 43;
export const ASSISTANT_HISTORY_PAYLOAD_SCHEMA_VERSION = 44;
export const ASSISTANT_APPLIED_EDITS_SCHEMA_VERSION = 47;
export const OCR_SEARCH_TERMS_BACKFILL_ID = "run-search-ocr-subject-terms:v1";
export const OCR_SEARCH_TERMS_COLUMN_SQL = "ALTER TABLE run_search ADD COLUMN ocr_subject_terms TEXT";

export const RUN_STATE_FACTS_TABLE_SQL = `CREATE TABLE run_state_facts (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL REFERENCES runs(id),
    payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
    kind TEXT GENERATED ALWAYS AS (json_extract(payload_json,'$.kind')) VIRTUAL NOT NULL
      CHECK(kind IN ('admitted','claimed','step-started','step-finished')),
    worker_id TEXT GENERATED ALWAYS AS (json_extract(payload_json,'$.workerId')) VIRTUAL,
    CHECK((kind='claimed')=(worker_id IS NOT NULL))
  ) STRICT`;
export const RUN_STATE_FACTS_BACKFILL_SELECT = `WITH retained AS (
      SELECT event.cursor,event.run_id,event.kind,json_extract(event.payload_json,'$.payload.event') AS fact
      FROM timeline_events event JOIN runs run ON run.id=event.run_id
      WHERE event.kind IN ('run.queued','run.claimed')
        OR (event.kind IN ('span.started','span.ended') AND json_extract(event.payload_json,'$.payload.event.kind')='task')
    )
    SELECT cursor,run_id,CASE kind
      WHEN 'run.queued' THEN json_object('kind','admitted','actorId',fact->>'$.actorId','title',fact->>'$.title','subtitle',fact->>'$.subtitle')
      WHEN 'run.claimed' THEN json_object('kind','claimed','workerId',fact->>'$.workerId','attempt',fact->>'$.attempt','at',fact->>'$.ts')
      WHEN 'span.started' THEN json_object('kind','step-started','attempt',fact->>'$.attempt','execution',fact->>'$.spanPath','at',fact->>'$.ts','name',fact->>'$.name')
      ELSE json_object('kind','step-finished','attempt',fact->>'$.attempt','execution',fact->>'$.spanPath','at',fact->>'$.ts',
        'outcome',fact->>'$.outcome','notRunReason',fact->>'$.notRunReason')
    END AS payload_json FROM retained ORDER BY cursor`;
export const RUN_SEARCH_ADMISSION_BACKFILL_SQL = `UPDATE run_search AS indexed
  SET actor_source_json=(SELECT json_group_array(json(CASE value->>'$.kind'
    WHEN 'queued' THEN json_object('kind','admission','runId',indexed.run_id,'actorId',value->>'$.event.payload.event.actorId')
    ELSE value END)) FROM json_each(indexed.actor_source_json))
  WHERE EXISTS (SELECT 1 FROM json_each(indexed.actor_source_json) WHERE value->>'$.kind'='queued')`;
const RUN_STATE_FACTS_MIGRATION_STATEMENTS = [
  RUN_STATE_FACTS_TABLE_SQL,
  `INSERT INTO run_state_facts(cursor,run_id,payload_json) ${RUN_STATE_FACTS_BACKFILL_SELECT}`,
  "CREATE INDEX run_state_facts_run_idx ON run_state_facts(run_id,cursor)",
  "CREATE UNIQUE INDEX run_state_facts_admission_idx ON run_state_facts(run_id) WHERE kind='admitted'",
  "CREATE INDEX run_state_facts_worker_idx ON run_state_facts(worker_id,cursor) WHERE kind='claimed'",
  `CREATE TRIGGER run_state_facts_immutable BEFORE UPDATE ON run_state_facts
    BEGIN SELECT RAISE(ABORT,'run-state-fact-immutable'); END`,
  RUN_SEARCH_ADMISSION_BACKFILL_SQL,
] as const;
export const LOG_DATABASE_CUTOVER_VERSION = LOG_DATABASE_CUTOVER_AUTHORITY_SCHEMA_VERSION;
export const RETIRED_STATE_LOG_TABLES = ["timeline_events", "debug_events"] as const;
export const LOG_DATABASE_CUTOVER_ID = "log-database-cutover:v1";
const RUN_EVIDENCE_MIGRATION = deepFreeze({ version: LOG_DATABASE_CUTOVER_VERSION, statements: [
  `CREATE TABLE run_evidence (
    cursor INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    workflow TEXT, run_id TEXT REFERENCES runs(id), worker_id TEXT,
    kind TEXT NOT NULL,
    occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL, retention_date TEXT NOT NULL,
    retention_class TEXT NOT NULL CHECK(retention_class IN ('ordinary','confirmed-operation','protected')),
    operation_id TEXT REFERENCES write_intents(id), operation_generation INTEGER, confirmed_at TEXT, system TEXT,
    payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
    CHECK(${RUN_EVIDENCE_SQL}),
    CHECK((retention_class='confirmed-operation')=(kind='operation-confirmed')),
    CHECK(kind<>'operation-confirmed' OR (run_id IS NOT NULL AND operation_id IS NOT NULL AND operation_generation>0 AND confirmed_at IS NOT NULL AND system IS NOT NULL))
  ) STRICT`,
  `INSERT INTO run_evidence SELECT * FROM timeline_events WHERE ${RUN_EVIDENCE_SQL} ORDER BY cursor`,
  `INSERT INTO sqlite_sequence(name,seq) SELECT 'run_evidence',seq FROM sqlite_sequence
    WHERE name='timeline_events' AND NOT EXISTS(SELECT 1 FROM sqlite_sequence WHERE name='run_evidence')`,
  `UPDATE sqlite_sequence SET seq=max(seq,coalesce((SELECT seq FROM sqlite_sequence WHERE name='timeline_events'),0))
    WHERE name='run_evidence'`,
  "CREATE INDEX run_evidence_run_idx ON run_evidence(run_id,cursor)",
  "CREATE INDEX run_evidence_workflow_idx ON run_evidence(workflow,cursor)",
  "CREATE INDEX run_evidence_transactions_idx ON run_evidence(julianday(confirmed_at),id)",
  "CREATE INDEX run_evidence_run_transactions_idx ON run_evidence(run_id,julianday(confirmed_at),id)",
  "CREATE UNIQUE INDEX run_evidence_confirmation_idx ON run_evidence(operation_id,operation_generation) WHERE kind='operation-confirmed'",
  `CREATE TRIGGER run_evidence_no_replace BEFORE INSERT ON run_evidence
    WHEN EXISTS(SELECT 1 FROM run_evidence WHERE id=NEW.id OR cursor=NEW.cursor
      OR (NEW.kind='operation-confirmed' AND kind='operation-confirmed' AND operation_id=NEW.operation_id AND operation_generation=NEW.operation_generation))
    BEGIN SELECT RAISE(ABORT,'timeline-identity-conflict'); END`,
  `CREATE TRIGGER run_evidence_immutable BEFORE UPDATE ON run_evidence
    BEGIN SELECT RAISE(ABORT,'run-evidence-immutable'); END`,
  `CREATE TRIGGER run_evidence_retained BEFORE DELETE ON run_evidence
    WHEN NOT EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=OLD.run_id)
    BEGIN SELECT RAISE(ABORT,'run-evidence-owner-deletion-required'); END`,
  ...changeLogTriggers("run_evidence"),
  `SELECT '${LOG_DATABASE_CUTOVER_ID}'`,
  "DELETE FROM authority_changes WHERE table_name='timeline_events'",
  "DROP TABLE timeline_events",
  "DROP TABLE debug_events",
] });
const PRE_BUILD_RUN_DELETION_ID = "pre-build-run-deletion:v1";
export const WORKER_CUSTODY_SCHEMA_VERSION = 24;
export const WORKER_CUSTODY_DROPPED_TABLES = ["worker_leases", "worker_controls", "browser_sessions"] as const;
export const isWorkerCustodyDroppedTable = (table: string): table is typeof WORKER_CUSTODY_DROPPED_TABLES[number] => (WORKER_CUSTODY_DROPPED_TABLES as readonly string[]).includes(table);
export const WORKER_CUSTODY_CONVERSION_ID = "worker-custody-forward-conversion:v1";
export const WORKER_CUSTODY_SCAN_ID = "worker-custody-grammar-scan:v1";

export const WORKER_CUSTODY_MIGRATION_STATEMENTS: readonly string[] = [
  `CREATE TEMP TABLE worker_pause_capture AS SELECT worker_id, directive='pause' AS paused FROM worker_leases lease
    WHERE lease_generation=(SELECT MAX(lease_generation) FROM worker_leases WHERE worker_id=lease.worker_id)`,
  "DROP TABLE worker_controls",
  "DROP TABLE browser_sessions",
  "DROP TABLE worker_leases",
  "PRAGMA defer_foreign_keys=ON",
  `CREATE TEMP TABLE worker_slot_capture AS SELECT slot.id, slot.workflow, slot.ordinal, json_extract(slot.payload_json,'$.poolIndex') AS pool_index,
    COALESCE(pause.paused,0) AS paused, slot.retired_at, slot.created_at, slot.updated_at
    FROM worker_slots slot LEFT JOIN worker_pause_capture pause ON pause.worker_id=slot.id`,
  "DROP TABLE worker_slots",
  `CREATE TABLE worker_slots (
 id TEXT PRIMARY KEY, workflow TEXT NOT NULL REFERENCES worker_pools(workflow), ordinal INTEGER NOT NULL UNIQUE CHECK(ordinal>0),
 pool_index INTEGER NOT NULL CHECK(pool_index>0), paused INTEGER NOT NULL CHECK(paused IN (0,1)),
 retired_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT`,
  "INSERT INTO worker_slots SELECT * FROM worker_slot_capture",
  `CREATE TRIGGER worker_slots_retained BEFORE DELETE ON worker_slots
BEGIN SELECT RAISE(ABORT,'worker-slot-retirement-retained'); END`,
  `CREATE TRIGGER worker_slots_identity BEFORE UPDATE ON worker_slots
WHEN NEW.id IS NOT OLD.id OR NEW.workflow IS NOT OLD.workflow OR NEW.ordinal IS NOT OLD.ordinal OR NEW.pool_index IS NOT OLD.pool_index
 OR NEW.created_at IS NOT OLD.created_at OR (OLD.retired_at IS NOT NULL AND NEW.retired_at IS NOT OLD.retired_at)
BEGIN SELECT RAISE(ABORT,'worker-slot-identity-immutable'); END`,
  `CREATE TRIGGER worker_slots_no_replace BEFORE INSERT ON worker_slots
WHEN EXISTS(SELECT 1 FROM worker_slots WHERE id=NEW.id OR ordinal=NEW.ordinal)
BEGIN SELECT RAISE(ABORT,'worker-slot-identity-conflict'); END`,
  "DROP TABLE worker_slot_capture",
  "DROP TABLE worker_pause_capture",
  `SELECT '${WORKER_CUSTODY_CONVERSION_ID}'`,
  `SELECT '${WORKER_CUSTODY_SCAN_ID}'`,
];

export const COMMAND_ROW_STATE_SCHEMA_VERSION = 33;
const COMMANDS_CHANGE_LOG_OBJECTS = CHANGE_LOG_MIGRATION.statements
  .filter(statement => /^CREATE (?:TRIGGER commands_(?:change|run_references)_|INDEX commands_request_family_idx )/u.test(statement));
export const COMMAND_ROW_STATE_MIGRATION = deepFreeze({ version: COMMAND_ROW_STATE_SCHEMA_VERSION, statements: [
  "PRAGMA defer_foreign_keys=ON",
  `UPDATE commands SET state='uncertain' WHERE state='refused'
    AND json_extract(outcome_json,'$.result.state')='rejected' AND json_extract(outcome_json,'$.result.code')='bulk-child-errored'`,
  "CREATE TEMP TABLE commands_capture AS SELECT * FROM commands",
  "DROP TABLE commands",
  `CREATE TABLE commands (
 id TEXT PRIMARY KEY, family TEXT NOT NULL, actor_id TEXT NOT NULL, parent_id TEXT REFERENCES commands(id),
 target_id TEXT, request_digest TEXT NOT NULL, request_json TEXT NOT NULL CHECK(json_valid(request_json)),
 state TEXT NOT NULL CHECK(state IN ('admitted','succeeded','refused','uncertain')),
 outcome_json TEXT CHECK(outcome_json IS NULL OR json_valid(outcome_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 CHECK((state='admitted')=(outcome_json IS NULL) OR (family='bulk-parent' AND state='succeeded' AND outcome_json IS NULL))
) STRICT`,
  "INSERT INTO commands SELECT * FROM commands_capture",
  "DROP TABLE commands_capture",
  "CREATE INDEX commands_parent_idx ON commands(parent_id)",
  `CREATE TRIGGER commands_bulk_immutable
        BEFORE UPDATE ON commands WHEN OLD.family = 'bulk-parent'
        BEGIN SELECT RAISE(ABORT,'commands-bulk-immutable'); END`,
  `CREATE TRIGGER commands_bulk_retained
        BEFORE DELETE ON commands WHEN OLD.family = 'bulk-parent'
        BEGIN SELECT RAISE(ABORT,'commands-bulk-retained'); END`,
  `CREATE TRIGGER commands_parent_immutable
        BEFORE UPDATE OF parent_id ON commands
        WHEN NEW.parent_id IS NOT OLD.parent_id
        BEGIN SELECT RAISE(ABORT,'commands-parent-immutable'); END`,
  `CREATE TRIGGER commands_parent_kind
        BEFORE INSERT ON commands
        WHEN NEW.parent_id IS NOT NULL AND
          (NEW.id = NEW.parent_id OR NEW.family <> 'run' OR
           NOT EXISTS (SELECT 1 FROM commands WHERE id = NEW.parent_id
             AND family = 'bulk-parent' AND parent_id IS NULL))
        BEGIN SELECT RAISE(ABORT,'commands-parent-kind'); END`,
  ...COMMANDS_CHANGE_LOG_OBJECTS,
] });

export const QUERY_INDEX_SCHEMA_VERSION = 37;
export const SCHEMA_37_QUERY_INDEXES = deepFreeze({
  checkpoints_run_idx: { on: "run_checkpoints(run_id,node_id,attempt,claim_generation)",
    serves: "a run's checkpoints in run deletion, the search index's latest node checkpoint and the stale-queue custody probe" },
  runs_queued_idx: { on: "runs(created_at,id) WHERE state='queued'", serves: "the cross-workflow claim of queued runs" },
  runs_parked_gate_idx: { on: "runs(created_at,id) WHERE state='parked-gate'", serves: "runs.listParkedAtGate" },
  runs_pause_idx: { on: "runs(pause_state,created_at,id) WHERE pause_state IS NOT NULL", serves: "runs.listByPauseState" },
  runs_batch_idx: { on: "runs(batch_id,created_at,id)", serves: "runs.listBySession" },
  runs_trace_idx: { on: "runs(trace_id,created_at,id)", serves: "runs.findByTrace" },
  commands_request_run_idx: { on: "commands(family,json_extract(request_json,'$.request.runId'))",
    serves: "lifecycle commands by request run: delegation refreshes and invocations, gate transitions, cancellation sources" },
  commands_outcome_run_idx: { on: "commands(family,json_extract(outcome_json,'$.result.runId'))",
    serves: "lifecycle commands by outcome run: the terminal evidence owner, resumes, continuation and root origins" },
  commands_target_run_idx: { on: "commands(family,json_extract(request_json,'$.target.runId'))", serves: "commands.listRunResumes, listRunBumpCommands and listRunPauses" },
  commands_target_idx: { on: "commands(family,target_id)", serves: "lifecycleJournal.listDelegationAdmissions and findDelegationOwner" },
  commands_runtime_generation_idx: { on: "commands(family,json_extract(request_json,'$.request.runtimeGeneration'))",
    serves: "the application admission and quit holds read on every claim" },
  commands_manifest_idx: { on: "commands(family,json_extract(request_json,'$.request.manifestId'))", serves: "lifecycleJournal.findDelegationInvocation" },
  commands_source_command_idx: { on: "commands(family,json_extract(request_json,'$.request.sourceCommandId'))",
    serves: "lifecycleJournal.findDelegationParentHold" },
  command_audits_target_run_idx: { on: "command_audits(json_extract(payload_json,'$.request.target.runId'),created_at,id)",
    serves: "the parked-write checks for a run" },
  write_intents_status_idx: { on: "write_intents(status,id)", serves: "the attempting write intents of one item" },
  write_intents_payload_run_idx: { on: "write_intents(json_extract(payload_json,'$.runId'),created_at,id)", serves: "writeIntents.listByRun" },
  diagnostics_retention_idx: { on: "diagnostic_snapshots(retention_kind,purge_after,id)",
    serves: "the ordinary diagnostic retention sweep, listRetentionDue and the retained-bytes total" },
});
export const QUERY_INDEX_MIGRATION = deepFreeze({ version: QUERY_INDEX_SCHEMA_VERSION, statements: [
  "DROP INDEX checkpoints_replay_idx",
  ...Object.entries(SCHEMA_37_QUERY_INDEXES).map(([name, index]) => `CREATE INDEX ${name} ON ${index.on}`),
] });

const SCHEMA_38_QUERY_INDEXES = deepFreeze({
  runs_queued_idx: { on: "runs(workflow,CASE priority WHEN 'interactive' THEN 0 ELSE 1 END,created_at,id) WHERE state='queued' AND pause_state IS NULL",
    serves: "the workflow-scoped worker claim" },
  runs_workflow_day_idx: { on: "runs(workflow,local_day,id)", serves: "workflow-filtered queue pagination" },
  runs_nonterminal_idx: { on: "runs(id) WHERE state<>'terminal' OR json_extract(lifecycle_json,'$.lifecycle.state') IS NOT 'terminal'",
    serves: "the command kernel's active-run check, including state drift" },
});

const SCHEMA_66_QUERY_INDEXES = deepFreeze({
  commands_target_write_attempt_idx: { on: "commands(family,json_extract(request_json,'$.target.writeAttemptId'))",
    serves: "commands.listSaveDecisions" },
});

export const QUERY_INDEXES = deepFreeze({ ...SCHEMA_37_QUERY_INDEXES, ...SCHEMA_38_QUERY_INDEXES, ...SCHEMA_66_QUERY_INDEXES });

export const ACTIVITY_CONFIRMATION_TIME_SQL = "julianday(json_extract(publication_json,'$.ledger.confirmedAt'))";

export const LIST_INDEX_SCHEMA_VERSION = 40;
export const LIST_INDEXES = deepFreeze({
  commands_child_idx: { on: "commands(parent_id) WHERE parent_id IS NOT NULL",
    serves: "the scoped command-group check a dashboard read runs after a peer write; commands_parent_idx counts the parentless rows and is not chosen" },
  runs_owned_idx: { on: "runs(owner_worker_id,created_at,id) WHERE owner_worker_id IS NOT NULL", serves: "runs.listByWorker" },
  runs_queue_order_idx: { on: "runs(CASE priority WHEN 'interactive' THEN 0 ELSE 1 END,julianday(enqueued_at),id)",
    serves: "the run list page's position rebuild in queue order" },
  runs_workflow_queue_order_idx: { on: "runs(workflow,CASE priority WHEN 'interactive' THEN 0 ELSE 1 END,julianday(enqueued_at),id)",
    serves: "the workflow-filtered run list page's position rebuild in queue order" },
  gates_run_idx: { on: "gate_results(run_id,created_at,id)", serves: "gateResults.listByRun" },
  notifications_actor_idx: { on: "notifications(actor_id,created_at,id)", serves: "notifications.listByActor" },
  run_batches_workflow_idx: { on: "run_batches(workflow,started_at,id)", serves: "runSessions.listByWorkflow" },
  failures_fingerprint_idx: { on: "run_failures(fingerprint,created_at,id)", serves: "failures.listByFingerprint and countByFingerprint" },
  ocr_approved_run_idx: { on: "ocr_approved_snapshots(run_id,created_at,id)", serves: "a run's approved OCR snapshots and the run foreign key" },
  dependencies_parent_run_idx: { on: "delegation_dependencies(parent_run_id,created_at,id)", serves: "delegationDependencies.listByParentRun on every worker heartbeat" },
  dependencies_parent_order_idx: { on: "delegation_dependencies(parent_run_id,id)", serves: "the queue list's dependencies for a page of runs" },
  debug_events_run_idx: { on: "debug_events(run_id) WHERE run_id IS NOT NULL", serves: "run deletion's removal of the run's debug events" },
  diagnostics_failure_idx: { on: "diagnostic_snapshots(failure_id)", serves: "the failure foreign key when run deletion removes a failure" },
  receipts_failure_idx: { on: "run_receipts(failure_id)", serves: "the failure foreign key when run deletion removes a failure" },
  attachments_conversation_idx: { on: "assistant_attachments(conversation_id)", serves: "the cascade when an expired conversation is deleted" },
});
export const LIST_INDEX_MIGRATION = deepFreeze({ version: LIST_INDEX_SCHEMA_VERSION, statements: [
  "ALTER TABLE delegation_dependencies ADD COLUMN parent_run_id TEXT GENERATED ALWAYS AS (json_extract(payload_json,'$.parentRunId')) VIRTUAL",
  ...Object.entries(LIST_INDEXES).map(([name, index]) => `CREATE INDEX ${name} ON ${index.on}`),
] });

function settingsConversionStatements(marker: string): string[] {
  return [
    "DROP TRIGGER settings_snapshots_immutable",
    "DROP TRIGGER command_audits_immutable",
    marker,
    `CREATE TRIGGER settings_snapshots_immutable BEFORE UPDATE ON settings_snapshots
      BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END`,
    `CREATE TRIGGER command_audits_immutable BEFORE UPDATE ON command_audits
      BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END`,
  ];
}

export const SQLITE_MIGRATIONS = deepFreeze([
  { version: 1, statements: [`CREATE TABLE database_states (
 id INTEGER PRIMARY KEY CHECK(id=1), schema_version INTEGER NOT NULL CHECK(schema_version>0),
 authority_generation INTEGER NOT NULL CHECK(authority_generation>=0), updated_at TEXT NOT NULL,
 search_generation INTEGER, search_state TEXT NOT NULL CHECK(search_state IN ('unbuilt','ready','invalid')),
 CHECK(search_state<>'ready' OR search_generation=authority_generation)
) STRICT;

CREATE TABLE database_upgrades (
 id TEXT PRIMARY KEY, upgrade_id TEXT NOT NULL, phase TEXT NOT NULL,
 backup_digest TEXT, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL,
 UNIQUE(upgrade_id,phase)
) STRICT;

CREATE TABLE settings_snapshots (
 id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>0), fingerprint TEXT NOT NULL,
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), captured_at TEXT NOT NULL
) STRICT;

CREATE TABLE commands (
 id TEXT PRIMARY KEY, family TEXT NOT NULL, actor_id TEXT NOT NULL, parent_id TEXT REFERENCES commands(id),
 target_id TEXT, request_digest TEXT NOT NULL, request_json TEXT NOT NULL CHECK(json_valid(request_json)),
 state TEXT NOT NULL CHECK(state IN ('admitted','executing','succeeded','refused','uncertain')),
 outcome_json TEXT CHECK(outcome_json IS NULL OR json_valid(outcome_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE command_audits (
 id TEXT PRIMARY KEY, command_id TEXT NOT NULL REFERENCES commands(id), code TEXT,
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL
) STRICT;

CREATE TABLE settings (
 id TEXT PRIMARY KEY CHECK(id='current'), revision INTEGER NOT NULL CHECK(revision>0),
 snapshot_id TEXT NOT NULL REFERENCES settings_snapshots(id), command_id TEXT NOT NULL REFERENCES commands(id),
 audit_id TEXT NOT NULL REFERENCES command_audits(id), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE run_batches (
 id TEXT PRIMARY KEY, workflow TEXT NOT NULL, started_at TEXT NOT NULL,
 group_in_queue INTEGER NOT NULL CHECK(group_in_queue IN (0,1)), version INTEGER NOT NULL CHECK(version>0),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL
) STRICT;

CREATE TABLE deleted_runs (
 run_id TEXT PRIMARY KEY, workflow TEXT NOT NULL, item_id TEXT NOT NULL, attempt INTEGER NOT NULL CHECK(attempt>0),
 run_number INTEGER CHECK(run_number IS NULL OR run_number>0), trace_id TEXT NOT NULL,
 command_id TEXT NOT NULL REFERENCES commands(id), deleted_at TEXT NOT NULL,
 cleanup_state TEXT NOT NULL CHECK(cleanup_state IN ('pending','complete')),
 receipt_json TEXT NOT NULL CHECK(json_valid(receipt_json)), files_json TEXT NOT NULL CHECK(json_valid(files_json)),
 UNIQUE(workflow,item_id,attempt)
) STRICT;

CREATE TABLE runs (
 id TEXT PRIMARY KEY, workflow TEXT NOT NULL, item_id TEXT NOT NULL, attempt INTEGER NOT NULL CHECK(attempt>0),
 run_number INTEGER CHECK(run_number IS NULL OR run_number>0), batch_id TEXT REFERENCES run_batches(id), parent_id TEXT REFERENCES runs(id),
 state TEXT NOT NULL CHECK(state IN ('queued','claimed','validating','running','parked-gate','parked-write','terminal')),
 outcome TEXT CHECK(outcome IS NULL OR outcome IN ('done','failed','cancelled','discarded','interrupted','superseded')),
 priority TEXT NOT NULL CHECK(priority IN ('interactive','bulk')), not_before TEXT,
 owner_worker_id TEXT, claim_generation INTEGER NOT NULL CHECK(claim_generation>=0), heartbeat_at TEXT,
 version INTEGER NOT NULL CHECK(version>0), settings_snapshot_id TEXT NOT NULL REFERENCES settings_snapshots(id),
 descriptor_version INTEGER NOT NULL, contract_fingerprint TEXT NOT NULL, trace_id TEXT NOT NULL,
 dry_run INTEGER NOT NULL CHECK(dry_run IN (0,1)), local_day TEXT NOT NULL, enqueued_at TEXT NOT NULL,
 session_id TEXT, envelope_json TEXT NOT NULL CHECK(json_valid(envelope_json)),
 lifecycle_json TEXT NOT NULL CHECK(json_valid(lifecycle_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE(workflow,item_id,attempt), UNIQUE(workflow,run_number),
 CHECK((state IN ('claimed','validating','running') AND owner_worker_id IS NOT NULL AND heartbeat_at IS NOT NULL AND claim_generation>0)
    OR (state NOT IN ('claimed','validating','running') AND owner_worker_id IS NULL AND heartbeat_at IS NULL)),
 CHECK((state='terminal')=(outcome IS NOT NULL))
) STRICT;

CREATE TABLE run_requests (
 id TEXT PRIMARY KEY, workflow TEXT NOT NULL, actor_id TEXT NOT NULL, consumed_by TEXT REFERENCES commands(id),
 expires_at TEXT NOT NULL, version INTEGER NOT NULL CHECK(version>0),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL
) STRICT;

CREATE TABLE run_delegations (
 id TEXT PRIMARY KEY, parent_run_id TEXT NOT NULL REFERENCES runs(id),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL
) STRICT;

CREATE TABLE delegation_dependencies (
 id TEXT PRIMARY KEY, delegation_id TEXT NOT NULL REFERENCES run_delegations(id),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL
) STRICT;

CREATE TABLE run_checkpoints (
 id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), workflow TEXT NOT NULL, item_id TEXT NOT NULL,
 node_id TEXT NOT NULL, attempt INTEGER NOT NULL CHECK(attempt>0), claim_generation INTEGER NOT NULL CHECK(claim_generation>0),
 output_digest TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL,
 UNIQUE(workflow,item_id,node_id,attempt,claim_generation)
) STRICT;

CREATE TABLE gate_results (
 id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), node_id TEXT NOT NULL, gate_id TEXT NOT NULL,
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL
) STRICT;

CREATE TABLE run_results (
 run_id TEXT PRIMARY KEY REFERENCES runs(id), workflow TEXT NOT NULL, attempt INTEGER NOT NULL CHECK(attempt>0),
 result_digest TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL
) STRICT;

CREATE TABLE run_failures (
 id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), fingerprint TEXT NOT NULL,
 code TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
 resolution_json TEXT CHECK(resolution_json IS NULL OR json_valid(resolution_json)),
 resolution_version INTEGER NOT NULL CHECK(resolution_version>0), created_at TEXT NOT NULL
) STRICT;

CREATE TABLE run_receipts (
 id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE REFERENCES run_results(run_id), workflow TEXT NOT NULL,
 attempt INTEGER NOT NULL CHECK(attempt>0), result TEXT NOT NULL, confidence TEXT NOT NULL,
 failure_id TEXT REFERENCES run_failures(id), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL
) STRICT;

CREATE TABLE write_intents (
 id TEXT PRIMARY KEY, system TEXT NOT NULL, idempotency_key TEXT NOT NULL, idempotency_key_digest TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('observed-present','attempting','committed','retryable','parked')),
 generation INTEGER NOT NULL CHECK(generation>0), run_id TEXT,
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
 publication_json TEXT CHECK(publication_json IS NULL OR json_valid(publication_json)),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE(system,idempotency_key), UNIQUE(idempotency_key_digest)
) STRICT;

CREATE TABLE write_attempts (
 id TEXT PRIMARY KEY, intent_id TEXT NOT NULL REFERENCES write_intents(id), generation INTEGER NOT NULL CHECK(generation>0),
 run_id TEXT NOT NULL, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL,
 UNIQUE(intent_id,generation)
) STRICT;

CREATE TABLE worker_pools (
 workflow TEXT PRIMARY KEY, desired_workers INTEGER NOT NULL CHECK(desired_workers BETWEEN 0 AND 3),
 version INTEGER NOT NULL CHECK(version>0), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE worker_slots (
 id TEXT PRIMARY KEY, workflow TEXT NOT NULL REFERENCES worker_pools(workflow), ordinal INTEGER NOT NULL UNIQUE CHECK(ordinal>0),
 membership_revision INTEGER NOT NULL CHECK(membership_revision>0),
 phase TEXT NOT NULL CHECK(phase IN ('starting','running','idle','waiting','paused','failed')),
 retired_at TEXT, retirement_command_id TEXT REFERENCES commands(id), reservation_command_id TEXT REFERENCES commands(id),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 CHECK((retired_at IS NULL)=(retirement_command_id IS NULL))
) STRICT;

CREATE TABLE worker_leases (
 id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES worker_slots(id), workflow TEXT NOT NULL,
 lease_generation INTEGER NOT NULL CHECK(lease_generation>0), control_revision INTEGER NOT NULL CHECK(control_revision>0),
 state TEXT NOT NULL, directive TEXT NOT NULL CHECK(directive IN ('run','pause','stop')),
 heartbeat_at TEXT, version INTEGER NOT NULL CHECK(version>0),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE(worker_id,lease_generation)
) STRICT;

CREATE TABLE worker_controls (
 command_id TEXT PRIMARY KEY REFERENCES commands(id), scope TEXT NOT NULL, worker_id TEXT REFERENCES worker_slots(id),
 phase TEXT NOT NULL CHECK(phase IN ('admitted','ready','executing','succeeded','refused','uncertain')),
 audited_at TEXT, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL
) STRICT;

CREATE TABLE browser_sessions (
 id TEXT PRIMARY KEY, worker_id TEXT NOT NULL REFERENCES worker_slots(id), lease_generation INTEGER NOT NULL CHECK(lease_generation>0),
 system TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('starting','authenticated','unknown','failed','closed')),
 auth_fingerprint TEXT NOT NULL, presentation TEXT NOT NULL CHECK(presentation IN ('headed','headless')),
 profile_revision INTEGER NOT NULL CHECK(profile_revision>0),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), opened_at TEXT NOT NULL, observed_at TEXT NOT NULL
) STRICT;

CREATE TABLE auth_leases (
 credential_key TEXT PRIMARY KEY, generation INTEGER NOT NULL CHECK(generation>0), holder_worker_id TEXT REFERENCES worker_slots(id),
 holder_system TEXT, state TEXT NOT NULL CHECK(state IN ('held','released')), expires_at TEXT NOT NULL,
 version INTEGER NOT NULL CHECK(version>0), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE notifications (
 id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, dedupe_fingerprint TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('read','unread')),
 seen_count INTEGER NOT NULL CHECK(seen_count>0), version INTEGER NOT NULL CHECK(version>0),
 run_id TEXT, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
 publications_json TEXT NOT NULL CHECK(json_valid(publications_json) AND json_type(publications_json)='array'),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(actor_id,dedupe_fingerprint)
) STRICT;

CREATE TABLE notification_states (
 id TEXT PRIMARY KEY, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE explorer_overrides (
 id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>0), command_id TEXT NOT NULL REFERENCES commands(id),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json))
) STRICT;

CREATE TABLE artifacts (
 id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('imported','extracted','generated')),
 workflow TEXT, source_sha256 TEXT, source_page INTEGER CHECK(source_page IS NULL OR source_page>0),
 form_type TEXT, page_kind TEXT, page_fingerprint TEXT, source_kind TEXT,
 session_id TEXT UNIQUE, manifest_id TEXT UNIQUE, sink_id TEXT UNIQUE, export_id TEXT UNIQUE,
 version INTEGER NOT NULL CHECK(version>0),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL,
 CHECK(kind<>'imported' OR (workflow IS NOT NULL AND source_sha256 IS NOT NULL)),
 CHECK(kind<>'extracted' OR (source_sha256 IS NOT NULL AND source_page IS NOT NULL AND page_fingerprint IS NOT NULL)),
 CHECK(kind<>'generated' OR ((sink_id IS NULL)<>(export_id IS NULL)))
) STRICT;

CREATE TABLE timeline_events (
 cursor INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
 workflow TEXT, run_id TEXT REFERENCES runs(id), worker_id TEXT,
 kind TEXT NOT NULL, occurred_at TEXT NOT NULL, recorded_at TEXT NOT NULL, retention_date TEXT NOT NULL,
 retention_class TEXT NOT NULL CHECK(retention_class IN ('ordinary','confirmed-operation','protected')),
 operation_id TEXT REFERENCES write_intents(id), operation_generation INTEGER, confirmed_at TEXT, system TEXT,
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
 CHECK((retention_class='confirmed-operation')=(kind='operation-confirmed')),
 CHECK(kind<>'operation-confirmed' OR (run_id IS NOT NULL AND operation_id IS NOT NULL AND operation_generation>0 AND confirmed_at IS NOT NULL AND system IS NOT NULL))
) STRICT;

CREATE TABLE diagnostic_snapshots (
 id TEXT PRIMARY KEY, run_id TEXT REFERENCES runs(id), origin_kind TEXT NOT NULL,
 failure_id TEXT REFERENCES run_failures(id), content_digest TEXT NOT NULL, retention_kind TEXT NOT NULL,
 purge_after TEXT, payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL
) STRICT;

CREATE TABLE diagnostic_files (
 id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL REFERENCES diagnostic_snapshots(id), artifact_id TEXT NOT NULL,
 kind TEXT NOT NULL, digest TEXT NOT NULL, sensitivity TEXT NOT NULL,
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL
) STRICT;

CREATE TABLE dryrun_results (
 id TEXT PRIMARY KEY, scenario_id TEXT NOT NULL, workflow TEXT NOT NULL, subject_label TEXT NOT NULL,
 manifest_digest TEXT NOT NULL, verdict TEXT NOT NULL, execution_state TEXT NOT NULL,
 run_id TEXT REFERENCES runs(id), trace_id TEXT, wall_time_ms INTEGER CHECK(wall_time_ms IS NULL OR wall_time_ms>=0),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL
) STRICT;

CREATE TABLE run_search (
 run_id TEXT PRIMARY KEY REFERENCES runs(id), workflow TEXT NOT NULL, trace TEXT NOT NULL, local_day TEXT NOT NULL,
 state TEXT NOT NULL, shape TEXT NOT NULL, dry_run INTEGER NOT NULL CHECK(dry_run IN (0,1)), enqueued_ms INTEGER NOT NULL,
 subject TEXT, actor_id TEXT, descriptor_version INTEGER NOT NULL, failure_code TEXT,
 has_receipt INTEGER NOT NULL CHECK(has_receipt IN (0,1)), has_diagnostic INTEGER NOT NULL CHECK(has_diagnostic IN (0,1)),
 systems_json TEXT NOT NULL CHECK(json_valid(systems_json)), source_version INTEGER NOT NULL CHECK(source_version>0),
 declaration_json TEXT CHECK(declaration_json IS NULL OR json_valid(declaration_json)),
 actor_source_json TEXT CHECK(actor_source_json IS NULL OR json_valid(actor_source_json)),
 metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;

CREATE INDEX commands_parent_idx ON commands(parent_id);

CREATE INDEX command_audits_command_idx ON command_audits(command_id,created_at,id);

CREATE INDEX runs_claim_idx ON runs(workflow,state,priority,not_before,enqueued_at,id);

CREATE INDEX runs_day_idx ON runs(local_day,workflow,enqueued_at,id);

CREATE INDEX runs_parent_idx ON runs(parent_id,id);

CREATE INDEX run_requests_expiry_idx ON run_requests(workflow,expires_at,id);

CREATE INDEX delegations_parent_idx ON run_delegations(parent_run_id,id);

CREATE INDEX dependencies_manifest_idx ON delegation_dependencies(delegation_id,id);

CREATE INDEX checkpoints_replay_idx ON run_checkpoints(workflow,item_id,node_id,attempt,claim_generation);

CREATE INDEX gates_owner_idx ON gate_results(run_id,node_id,gate_id);

CREATE INDEX failures_run_idx ON run_failures(run_id,created_at,id);

CREATE INDEX write_intents_owner_idx ON write_intents(run_id,status,id);

CREATE INDEX worker_leases_current_idx ON worker_leases(worker_id,lease_generation DESC);

CREATE INDEX worker_controls_pending_idx ON worker_controls(scope,audited_at,command_id);

CREATE INDEX browser_sessions_worker_idx ON browser_sessions(worker_id,lease_generation,system,id);

CREATE INDEX notifications_inbox_idx ON notifications(actor_id,status,updated_at,id);

CREATE INDEX artifacts_source_idx ON artifacts(kind,source_sha256,created_at,id);

CREATE INDEX timeline_run_idx ON timeline_events(run_id,cursor);

CREATE INDEX timeline_workflow_idx ON timeline_events(workflow,cursor);

CREATE INDEX timeline_retention_idx ON timeline_events(retention_class,retention_date,cursor);

CREATE INDEX timeline_transactions_idx ON timeline_events(confirmed_at,id);

CREATE INDEX timeline_run_transactions_idx ON timeline_events(run_id,confirmed_at,id);

CREATE INDEX diagnostics_run_idx ON diagnostic_snapshots(run_id,created_at,id);

CREATE INDEX diagnostic_files_snapshot_idx ON diagnostic_files(snapshot_id,id);

CREATE INDEX run_search_day_idx ON run_search(local_day,run_id);

CREATE INDEX run_search_workflow_idx ON run_search(workflow,local_day,run_id);

CREATE INDEX run_search_state_idx ON run_search(state,local_day,run_id);

CREATE UNIQUE INDEX timeline_confirmation_idx ON timeline_events(operation_id,operation_generation) WHERE kind='operation-confirmed';
CREATE UNIQUE INDEX worker_controls_unresolved_idx ON worker_controls(scope) WHERE audited_at IS NULL;

CREATE TRIGGER runs_no_resurrection BEFORE INSERT ON runs
WHEN EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=NEW.id OR (workflow=NEW.workflow AND item_id=NEW.item_id AND attempt=NEW.attempt) OR (workflow=NEW.workflow AND run_number=NEW.run_number))
BEGIN SELECT RAISE(ABORT,'run-identity-deleted'); END;
CREATE TRIGGER runs_delete_tombstone BEFORE DELETE ON runs
WHEN OLD.state<>'terminal' OR NOT EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=OLD.id)
BEGIN SELECT RAISE(ABORT,'terminal-run-tombstone-required'); END;
CREATE TRIGGER deleted_runs_identity BEFORE UPDATE ON deleted_runs
WHEN NEW.run_id IS NOT OLD.run_id OR NEW.workflow IS NOT OLD.workflow OR NEW.item_id IS NOT OLD.item_id
 OR NEW.attempt IS NOT OLD.attempt OR NEW.run_number IS NOT OLD.run_number OR NEW.trace_id IS NOT OLD.trace_id
 OR NEW.command_id IS NOT OLD.command_id OR NEW.deleted_at IS NOT OLD.deleted_at
 OR NEW.receipt_json IS NOT OLD.receipt_json OR NEW.files_json IS NOT OLD.files_json
 OR NOT(OLD.cleanup_state='pending' AND NEW.cleanup_state='complete')
BEGIN SELECT RAISE(ABORT,'deletion-evidence-immutable'); END;
CREATE TRIGGER write_intents_no_retry BEFORE UPDATE ON write_intents
WHEN (OLD.status='parked' AND NEW.status='attempting')
 OR (OLD.status IN ('committed','observed-present') AND NEW.status IS NOT OLD.status)
 OR NEW.id IS NOT OLD.id OR NEW.system IS NOT OLD.system OR NEW.idempotency_key IS NOT OLD.idempotency_key
 OR NEW.idempotency_key_digest IS NOT OLD.idempotency_key_digest
BEGIN SELECT RAISE(ABORT,'write-retry-or-identity-refused'); END;
CREATE TRIGGER timeline_events_immutable BEFORE UPDATE ON timeline_events
BEGIN SELECT RAISE(ABORT,'timeline-history-immutable'); END;
CREATE TRIGGER timeline_events_confirmed_retained BEFORE DELETE ON timeline_events
WHEN OLD.retention_class IN ('confirmed-operation','protected') AND NOT EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=OLD.run_id)
BEGIN SELECT RAISE(ABORT,'protected-timeline-owner-deletion-required'); END;
CREATE TRIGGER notification_publications_immutable BEFORE UPDATE ON notifications
WHEN EXISTS(SELECT 1 FROM json_each(OLD.publications_json) prior WHERE NOT EXISTS(
 SELECT 1 FROM json_each(NEW.publications_json) added WHERE added.key=prior.key AND added.value=prior.value))
BEGIN SELECT RAISE(ABORT,'notification-publication-immutable'); END;
CREATE TRIGGER notification_publications_unique_insert BEFORE INSERT ON notifications
WHEN EXISTS(SELECT 1 FROM json_each(NEW.publications_json) a JOIN json_each(NEW.publications_json) b
 ON a.key<>b.key AND json_extract(a.value,'$.sourceId')=json_extract(b.value,'$.sourceId'))
 OR EXISTS(SELECT 1 FROM notifications n,json_each(n.publications_json) prior,json_each(NEW.publications_json) added
 WHERE json_extract(prior.value,'$.sourceId')=json_extract(added.value,'$.sourceId'))
BEGIN SELECT RAISE(ABORT,'notification-publication-source-conflict'); END;
CREATE TRIGGER notification_publications_unique_update BEFORE UPDATE ON notifications
WHEN EXISTS(SELECT 1 FROM json_each(NEW.publications_json) a JOIN json_each(NEW.publications_json) b
 ON a.key<>b.key AND json_extract(a.value,'$.sourceId')=json_extract(b.value,'$.sourceId'))
 OR EXISTS(SELECT 1 FROM notifications n,json_each(n.publications_json) prior,json_each(NEW.publications_json) added
 WHERE n.id<>OLD.id AND json_extract(prior.value,'$.sourceId')=json_extract(added.value,'$.sourceId'))
BEGIN SELECT RAISE(ABORT,'notification-publication-source-conflict'); END;
CREATE TRIGGER browser_sessions_closed BEFORE UPDATE ON browser_sessions
WHEN OLD.state='closed' AND NEW.state<>'closed'
BEGIN SELECT RAISE(ABORT,'closed-browser-session-cannot-reopen'); END;
CREATE TRIGGER artifacts_import_submission BEFORE UPDATE ON artifacts
WHEN OLD.kind='imported' AND json_type(OLD.payload_json,'$.submittedJson')='text' AND
 (NEW.id IS NOT OLD.id OR NEW.session_id IS NOT OLD.session_id OR NEW.manifest_id IS NOT OLD.manifest_id
 OR NEW.source_sha256 IS NOT OLD.source_sha256 OR NEW.kind IS NOT OLD.kind OR NEW.workflow IS NOT OLD.workflow
 OR json_extract(NEW.payload_json,'$.submittedJson') IS NOT json_extract(OLD.payload_json,'$.submittedJson'))
BEGIN SELECT RAISE(ABORT,'submitted-import-immutable'); END;
CREATE TRIGGER artifacts_generated_evidence BEFORE UPDATE ON artifacts
WHEN OLD.kind='generated' AND (NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind OR NEW.sink_id IS NOT OLD.sink_id
 OR NEW.export_id IS NOT OLD.export_id OR NEW.created_at IS NOT OLD.created_at OR NEW.version<>OLD.version+1
 OR (json_extract(OLD.payload_json,'$.exportEvidenceJson') IS NOT NULL AND json_extract(NEW.payload_json,'$.exportEvidenceJson') IS NOT json_extract(OLD.payload_json,'$.exportEvidenceJson'))
 OR (json_extract(OLD.payload_json,'$.exportEvidenceFingerprint') IS NOT NULL AND json_extract(NEW.payload_json,'$.exportEvidenceFingerprint') IS NOT json_extract(OLD.payload_json,'$.exportEvidenceFingerprint'))
 OR json_extract(NEW.payload_json,'$.exportRequest') IS NOT json_extract(OLD.payload_json,'$.exportRequest')
 OR json_extract(NEW.payload_json,'$.registration') IS NOT json_extract(OLD.payload_json,'$.registration')
 OR EXISTS(SELECT 1 FROM json_each(OLD.payload_json,'$.versions') prior WHERE NOT EXISTS(SELECT 1 FROM json_each(NEW.payload_json,'$.versions') added WHERE added.key=prior.key AND added.value=prior.value))
 OR EXISTS(SELECT 1 FROM json_each(OLD.payload_json,'$.updates') prior WHERE NOT EXISTS(SELECT 1 FROM json_each(NEW.payload_json,'$.updates') added WHERE added.key=prior.key
 AND json_remove(added.value,'$.record.state','$.record.projectedAt')=json_remove(prior.value,'$.record.state','$.record.projectedAt')
 AND (json_extract(prior.value,'$.record.state')='pending' OR added.value=prior.value))))
BEGIN SELECT RAISE(ABORT,'generated-artifact-evidence-immutable'); END;

CREATE TRIGGER deleted_runs_no_replace BEFORE INSERT ON deleted_runs
WHEN EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=NEW.run_id OR (workflow=NEW.workflow AND item_id=NEW.item_id AND attempt=NEW.attempt))
BEGIN SELECT RAISE(ABORT,'retained-identity-conflict'); END;

CREATE TRIGGER deleted_runs_retained BEFORE DELETE ON deleted_runs
BEGIN SELECT RAISE(ABORT,'retained-evidence-required'); END;

CREATE TRIGGER command_audits_no_replace BEFORE INSERT ON command_audits
WHEN EXISTS(SELECT 1 FROM command_audits WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT,'retained-identity-conflict'); END;

CREATE TRIGGER command_audits_immutable BEFORE UPDATE ON command_audits
BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END;

CREATE TRIGGER command_audits_retained BEFORE DELETE ON command_audits
BEGIN SELECT RAISE(ABORT,'retained-evidence-required'); END;

CREATE TRIGGER settings_snapshots_no_replace BEFORE INSERT ON settings_snapshots
WHEN EXISTS(SELECT 1 FROM settings_snapshots WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT,'retained-identity-conflict'); END;

CREATE TRIGGER settings_snapshots_immutable BEFORE UPDATE ON settings_snapshots
BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END;

CREATE TRIGGER settings_snapshots_retained BEFORE DELETE ON settings_snapshots
BEGIN SELECT RAISE(ABORT,'retained-evidence-required'); END;

CREATE TRIGGER gate_results_no_replace BEFORE INSERT ON gate_results
WHEN EXISTS(SELECT 1 FROM gate_results WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT,'retained-identity-conflict'); END;

CREATE TRIGGER gate_results_immutable BEFORE UPDATE ON gate_results
BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END;

CREATE TRIGGER gate_results_owner_delete BEFORE DELETE ON gate_results
WHEN NOT EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=OLD.run_id)
BEGIN SELECT RAISE(ABORT,'owner-deletion-required'); END;

CREATE TRIGGER run_checkpoints_no_replace BEFORE INSERT ON run_checkpoints
WHEN EXISTS(SELECT 1 FROM run_checkpoints WHERE id=NEW.id OR (workflow=NEW.workflow AND item_id=NEW.item_id AND node_id=NEW.node_id AND attempt=NEW.attempt AND claim_generation=NEW.claim_generation))
BEGIN SELECT RAISE(ABORT,'retained-identity-conflict'); END;

CREATE TRIGGER run_checkpoints_immutable BEFORE UPDATE ON run_checkpoints
BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END;

CREATE TRIGGER run_checkpoints_owner_delete BEFORE DELETE ON run_checkpoints
WHEN NOT EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=OLD.run_id)
BEGIN SELECT RAISE(ABORT,'owner-deletion-required'); END;

CREATE TRIGGER run_results_no_replace BEFORE INSERT ON run_results
WHEN EXISTS(SELECT 1 FROM run_results WHERE run_id=NEW.run_id)
BEGIN SELECT RAISE(ABORT,'retained-identity-conflict'); END;

CREATE TRIGGER run_results_immutable BEFORE UPDATE ON run_results
BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END;

CREATE TRIGGER run_results_owner_delete BEFORE DELETE ON run_results
WHEN NOT EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=OLD.run_id)
BEGIN SELECT RAISE(ABORT,'owner-deletion-required'); END;

CREATE TRIGGER dryrun_results_no_replace BEFORE INSERT ON dryrun_results
WHEN EXISTS(SELECT 1 FROM dryrun_results WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT,'retained-identity-conflict'); END;

CREATE TRIGGER dryrun_results_immutable BEFORE UPDATE ON dryrun_results
BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END;

CREATE TRIGGER dryrun_results_owner_delete BEFORE DELETE ON dryrun_results
WHEN NOT EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=OLD.run_id)
BEGIN SELECT RAISE(ABORT,'owner-deletion-required'); END;

CREATE TRIGGER run_receipts_no_replace BEFORE INSERT ON run_receipts
WHEN EXISTS(SELECT 1 FROM run_receipts WHERE id=NEW.id OR run_id=NEW.run_id)
BEGIN SELECT RAISE(ABORT,'retained-identity-conflict'); END;

CREATE TRIGGER run_receipts_immutable BEFORE UPDATE ON run_receipts
BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END;

CREATE TRIGGER run_receipts_owner_delete BEFORE DELETE ON run_receipts
WHEN NOT EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=OLD.run_id)
BEGIN SELECT RAISE(ABORT,'owner-deletion-required'); END;

CREATE TRIGGER write_attempts_no_replace BEFORE INSERT ON write_attempts
WHEN EXISTS(SELECT 1 FROM write_attempts WHERE id=NEW.id OR (intent_id=NEW.intent_id AND generation=NEW.generation))
BEGIN SELECT RAISE(ABORT,'retained-identity-conflict'); END;

CREATE TRIGGER write_attempts_immutable BEFORE UPDATE ON write_attempts
WHEN NEW.id IS NOT OLD.id OR NEW.intent_id IS NOT OLD.intent_id OR NEW.generation IS NOT OLD.generation
 OR NEW.run_id IS NOT OLD.run_id OR json_extract(OLD.payload_json,'$.outcome.state')<>'attempting'
 OR json_remove(NEW.payload_json,'$.outcome','$.recordedAt') IS NOT json_remove(OLD.payload_json,'$.outcome','$.recordedAt')
BEGIN SELECT RAISE(ABORT,'write-attempt-proof-immutable'); END;

CREATE TRIGGER write_attempts_retained BEFORE DELETE ON write_attempts
BEGIN SELECT RAISE(ABORT,'retained-evidence-required'); END;

CREATE TRIGGER database_upgrades_no_replace BEFORE INSERT ON database_upgrades
WHEN EXISTS(SELECT 1 FROM database_upgrades WHERE id=NEW.id OR (upgrade_id=NEW.upgrade_id AND phase=NEW.phase))
BEGIN SELECT RAISE(ABORT,'retained-identity-conflict'); END;

CREATE TRIGGER database_upgrades_immutable BEFORE UPDATE ON database_upgrades
BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END;

CREATE TRIGGER database_upgrades_retained BEFORE DELETE ON database_upgrades
BEGIN SELECT RAISE(ABORT,'retained-evidence-required'); END;

CREATE TRIGGER write_intents_retained BEFORE DELETE ON write_intents
BEGIN SELECT RAISE(ABORT,'write-identity-retained'); END;
CREATE TRIGGER deleted_runs_terminal BEFORE INSERT ON deleted_runs
WHEN NOT EXISTS(SELECT 1 FROM runs WHERE id=NEW.run_id AND state='terminal')
 OR EXISTS(SELECT 1 FROM write_intents WHERE run_id=NEW.run_id AND status IN ('attempting','parked'))
BEGIN SELECT RAISE(ABORT,'run-deletion-unsafe'); END;
CREATE TRIGGER artifacts_retained BEFORE DELETE ON artifacts
WHEN OLD.kind='generated' OR (OLD.kind='imported' AND json_type(OLD.payload_json,'$.submittedJson')='text')
BEGIN SELECT RAISE(ABORT,'artifact-evidence-retained'); END;
CREATE UNIQUE INDEX browser_sessions_profile_owner_idx ON browser_sessions(worker_id,system) WHERE state<>'closed';
CREATE TRIGGER worker_slots_retained BEFORE DELETE ON worker_slots
BEGIN SELECT RAISE(ABORT,'worker-slot-retirement-retained'); END;
CREATE TRIGGER auth_leases_retained BEFORE DELETE ON auth_leases
BEGIN SELECT RAISE(ABORT,'auth-lease-identity-retained'); END;
CREATE TRIGGER write_intents_no_replace BEFORE INSERT ON write_intents
WHEN EXISTS(SELECT 1 FROM write_intents WHERE id=NEW.id OR (system=NEW.system AND idempotency_key=NEW.idempotency_key) OR idempotency_key_digest=NEW.idempotency_key_digest)
BEGIN SELECT RAISE(ABORT,'write-identity-conflict'); END;
CREATE TRIGGER artifacts_no_replace BEFORE INSERT ON artifacts
WHEN EXISTS(SELECT 1 FROM artifacts WHERE id=NEW.id OR session_id=NEW.session_id OR manifest_id=NEW.manifest_id OR sink_id=NEW.sink_id OR export_id=NEW.export_id)
BEGIN SELECT RAISE(ABORT,'artifact-identity-conflict'); END;
CREATE TRIGGER artifacts_identity BEFORE UPDATE ON artifacts
WHEN NEW.id IS NOT OLD.id OR NEW.kind IS NOT OLD.kind OR NEW.workflow IS NOT OLD.workflow
 OR NEW.source_sha256 IS NOT OLD.source_sha256 OR NEW.source_page IS NOT OLD.source_page
 OR NEW.form_type IS NOT OLD.form_type OR NEW.page_kind IS NOT OLD.page_kind
 OR NEW.page_fingerprint IS NOT OLD.page_fingerprint OR NEW.source_kind IS NOT OLD.source_kind
 OR NEW.session_id IS NOT OLD.session_id OR NEW.manifest_id IS NOT OLD.manifest_id
 OR NEW.sink_id IS NOT OLD.sink_id OR NEW.export_id IS NOT OLD.export_id OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT,'artifact-provenance-immutable'); END;
CREATE TRIGGER runs_identity BEFORE UPDATE ON runs
WHEN NEW.id IS NOT OLD.id OR NEW.workflow IS NOT OLD.workflow OR NEW.item_id IS NOT OLD.item_id
 OR NEW.attempt IS NOT OLD.attempt OR NEW.run_number IS NOT OLD.run_number OR NEW.trace_id IS NOT OLD.trace_id
 OR NEW.settings_snapshot_id IS NOT OLD.settings_snapshot_id OR NEW.descriptor_version IS NOT OLD.descriptor_version
 OR NEW.contract_fingerprint IS NOT OLD.contract_fingerprint OR NEW.created_at IS NOT OLD.created_at
 OR EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=NEW.id OR (workflow=NEW.workflow AND item_id=NEW.item_id AND attempt=NEW.attempt) OR (workflow=NEW.workflow AND run_number=NEW.run_number))
BEGIN SELECT RAISE(ABORT,'run-identity-immutable-or-deleted'); END;
CREATE TRIGGER worker_slots_identity BEFORE UPDATE ON worker_slots
WHEN NEW.id IS NOT OLD.id OR NEW.workflow IS NOT OLD.workflow OR NEW.ordinal IS NOT OLD.ordinal
 OR NEW.created_at IS NOT OLD.created_at OR (OLD.retired_at IS NOT NULL AND (NEW.retired_at IS NOT OLD.retired_at OR NEW.retirement_command_id IS NOT OLD.retirement_command_id))
BEGIN SELECT RAISE(ABORT,'worker-slot-identity-immutable'); END;
CREATE TRIGGER worker_slots_no_replace BEFORE INSERT ON worker_slots
WHEN EXISTS(SELECT 1 FROM worker_slots WHERE id=NEW.id OR ordinal=NEW.ordinal)
BEGIN SELECT RAISE(ABORT,'worker-slot-identity-conflict'); END;
CREATE TRIGGER browser_sessions_no_replace BEFORE INSERT ON browser_sessions
WHEN EXISTS(SELECT 1 FROM browser_sessions WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT,'browser-session-identity-conflict'); END;
CREATE TRIGGER notifications_no_replace BEFORE INSERT ON notifications
WHEN EXISTS(SELECT 1 FROM notifications WHERE id=NEW.id OR (actor_id=NEW.actor_id AND dedupe_fingerprint=NEW.dedupe_fingerprint))
BEGIN SELECT RAISE(ABORT,'notification-identity-conflict'); END;
CREATE TRIGGER run_failures_evidence BEFORE UPDATE ON run_failures
WHEN NEW.id IS NOT OLD.id OR NEW.run_id IS NOT OLD.run_id OR NEW.fingerprint IS NOT OLD.fingerprint
 OR NEW.code IS NOT OLD.code OR NEW.payload_json IS NOT OLD.payload_json OR NEW.created_at IS NOT OLD.created_at
 OR NEW.resolution_version<>OLD.resolution_version+1
BEGIN SELECT RAISE(ABORT,'failure-evidence-immutable'); END;
CREATE TRIGGER run_failures_no_replace BEFORE INSERT ON run_failures
WHEN EXISTS(SELECT 1 FROM run_failures WHERE id=NEW.id)
BEGIN SELECT RAISE(ABORT,'failure-identity-conflict'); END;

CREATE TRIGGER auth_leases_no_replace BEFORE INSERT ON auth_leases
WHEN EXISTS(SELECT 1 FROM auth_leases WHERE credential_key=NEW.credential_key)
BEGIN SELECT RAISE(ABORT,'auth-lease-identity-conflict'); END;
CREATE TRIGGER timeline_events_no_replace BEFORE INSERT ON timeline_events
WHEN EXISTS(SELECT 1 FROM timeline_events WHERE id=NEW.id OR cursor=NEW.cursor
 OR (NEW.kind='operation-confirmed' AND kind='operation-confirmed' AND operation_id=NEW.operation_id AND operation_generation=NEW.operation_generation))
BEGIN SELECT RAISE(ABORT,'timeline-identity-conflict'); END;

CREATE TRIGGER command_audits_no_bulk_parent
        BEFORE INSERT ON command_audits
        WHEN EXISTS (SELECT 1 FROM commands WHERE id = NEW.command_id AND family = 'bulk-parent')
        BEGIN SELECT RAISE(ABORT,'command-audits-no-bulk-parent'); END;

CREATE TRIGGER commands_bulk_immutable
        BEFORE UPDATE ON commands WHEN OLD.family = 'bulk-parent'
        BEGIN SELECT RAISE(ABORT,'commands-bulk-immutable'); END;

CREATE TRIGGER commands_bulk_retained
        BEFORE DELETE ON commands WHEN OLD.family = 'bulk-parent'
        BEGIN SELECT RAISE(ABORT,'commands-bulk-retained'); END;

CREATE TRIGGER commands_parent_immutable
        BEFORE UPDATE OF parent_id ON commands
        WHEN NEW.parent_id IS NOT OLD.parent_id
        BEGIN SELECT RAISE(ABORT,'commands-parent-immutable'); END;

CREATE TRIGGER commands_parent_kind
        BEFORE INSERT ON commands
        WHEN NEW.parent_id IS NOT NULL AND
          (NEW.id = NEW.parent_id OR NEW.family <> 'run' OR
           NOT EXISTS (SELECT 1 FROM commands WHERE id = NEW.parent_id
             AND family = 'bulk-parent' AND parent_id IS NULL))
        BEGIN SELECT RAISE(ABORT,'commands-parent-kind'); END;

CREATE TRIGGER artifacts_extracted_immutable BEFORE UPDATE ON artifacts
WHEN OLD.kind='extracted'
BEGIN SELECT RAISE(ABORT,'artifacts-extracted-immutable'); END;

CREATE TRIGGER worker_pools_retained BEFORE DELETE ON worker_pools
BEGIN SELECT RAISE(ABORT,'worker-pools-retained'); END;

CREATE TRIGGER run_batches_retained
        BEFORE DELETE ON "run_batches"
        BEGIN SELECT RAISE(ABORT,'run-batches-retained'); END;

CREATE TRIGGER run_batches_presentation
        BEFORE UPDATE ON run_batches
        WHEN NEW.id IS NOT OLD.id OR NEW.workflow IS NOT OLD.workflow
          OR NEW.started_at IS NOT OLD.started_at OR NEW.created_at IS NOT OLD.created_at
          OR EXISTS (SELECT fullkey, type, atom FROM json_tree(json_remove(NEW.payload_json, '$.groupInQueue', '$.version')) EXCEPT SELECT fullkey, type, atom FROM json_tree(json_remove(OLD.payload_json, '$.groupInQueue', '$.version')))
          OR EXISTS (SELECT fullkey, type, atom FROM json_tree(json_remove(OLD.payload_json, '$.groupInQueue', '$.version')) EXCEPT SELECT fullkey, type, atom FROM json_tree(json_remove(NEW.payload_json, '$.groupInQueue', '$.version')))
          OR NEW.version <> OLD.version + 1
          OR NEW.version IS NOT json_extract(NEW.payload_json, '$.version')
          OR NEW.group_in_queue IS NOT json_extract(NEW.payload_json, '$.groupInQueue')
        BEGIN SELECT RAISE(ABORT,'run-batches-presentation'); END;

CREATE TRIGGER runs_completion_immutable BEFORE UPDATE ON runs
        WHEN (json_type(OLD.lifecycle_json, '$.completion') IS 'object' AND (
            json_extract(NEW.lifecycle_json, '$.completion') IS NOT json_extract(OLD.lifecycle_json, '$.completion')
            OR json_extract(NEW.lifecycle_json, '$.lifecycle') IS NOT json_extract(OLD.lifecycle_json, '$.lifecycle')
            OR NEW.claim_generation IS NOT OLD.claim_generation))
          OR (json_type(OLD.lifecycle_json, '$.completion') IS NULL AND json_type(NEW.lifecycle_json, '$.completion') IS 'object' AND (
            OLD.state NOT IN ('claimed','validating','running')
            OR json_extract(NEW.lifecycle_json, '$.completion.claim.workerId') IS NOT OLD.owner_worker_id
            OR json_extract(NEW.lifecycle_json, '$.completion.claim.claimGeneration') IS NOT OLD.claim_generation
            OR json_extract(NEW.lifecycle_json, '$.completion.expectedVersion') IS NOT OLD.version
            OR NEW.version IS NOT OLD.version + 1
            OR json_extract(NEW.lifecycle_json, '$.updatedAt') IS NOT json_extract(NEW.lifecycle_json, '$.completion.authorizedAt')))
        BEGIN SELECT RAISE(ABORT,'runs-completion-immutable'); END;

CREATE TRIGGER runs_completion_insert BEFORE INSERT ON runs
        WHEN COALESCE(json_extract(NEW.lifecycle_json, '$.lifecycle.outcome') IN ('done','failed'), 0)
          IS NOT (json_type(NEW.lifecycle_json, '$.completion') IS 'object')
          OR (json_type(NEW.lifecycle_json, '$.completion') IS 'object' AND (
            json_extract(NEW.lifecycle_json, '$.completion.schemaVersion') IS NOT 1
            OR json_extract(NEW.lifecycle_json, '$.lifecycle.state') IS NOT 'terminal'
            OR json_extract(NEW.lifecycle_json, '$.completion.kind') IS NOT json_extract(NEW.lifecycle_json, '$.lifecycle.outcome')
            OR json_extract(NEW.lifecycle_json, '$.completion.authorizedAt') IS NOT json_extract(NEW.lifecycle_json, '$.lifecycle.endedAt')
            OR json_extract(NEW.lifecycle_json, '$.completion.claim.claimGeneration') IS NOT NEW.claim_generation
            OR json_type(NEW.lifecycle_json, '$.completion.claim.workerId') IS NOT 'text'
            OR json_type(NEW.lifecycle_json, '$.completion.expectedVersion') IS NOT 'integer'
            OR json_extract(NEW.lifecycle_json, '$.completion.expectedVersion') < 1
            OR NEW.version < json_extract(NEW.lifecycle_json, '$.completion.expectedVersion') + 1
            OR (json_extract(NEW.lifecycle_json, '$.completion.kind') = 'failed' AND
              json_extract(NEW.lifecycle_json, '$.completion.failureId') IS NOT json_extract(NEW.lifecycle_json, '$.lifecycle.failureId'))
            OR (json_extract(NEW.lifecycle_json, '$.completion.kind') = 'done' AND
              json_type(NEW.lifecycle_json, '$.completion.resultDigest') IS NOT 'text')
          ))
        BEGIN SELECT RAISE(ABORT,'runs-completion-insert'); END;

CREATE TRIGGER runs_completion_update BEFORE UPDATE ON runs
        WHEN COALESCE(json_extract(NEW.lifecycle_json, '$.lifecycle.outcome') IN ('done','failed'), 0)
          IS NOT (json_type(NEW.lifecycle_json, '$.completion') IS 'object')
          OR (json_type(NEW.lifecycle_json, '$.completion') IS 'object' AND (
            json_extract(NEW.lifecycle_json, '$.completion.schemaVersion') IS NOT 1
            OR json_extract(NEW.lifecycle_json, '$.lifecycle.state') IS NOT 'terminal'
            OR json_extract(NEW.lifecycle_json, '$.completion.kind') IS NOT json_extract(NEW.lifecycle_json, '$.lifecycle.outcome')
            OR json_extract(NEW.lifecycle_json, '$.completion.authorizedAt') IS NOT json_extract(NEW.lifecycle_json, '$.lifecycle.endedAt')
            OR json_extract(NEW.lifecycle_json, '$.completion.claim.claimGeneration') IS NOT NEW.claim_generation
            OR json_type(NEW.lifecycle_json, '$.completion.claim.workerId') IS NOT 'text'
            OR json_type(NEW.lifecycle_json, '$.completion.expectedVersion') IS NOT 'integer'
            OR json_extract(NEW.lifecycle_json, '$.completion.expectedVersion') < 1
            OR NEW.version < json_extract(NEW.lifecycle_json, '$.completion.expectedVersion') + 1
            OR (json_extract(NEW.lifecycle_json, '$.completion.kind') = 'failed' AND
              json_extract(NEW.lifecycle_json, '$.completion.failureId') IS NOT json_extract(NEW.lifecycle_json, '$.lifecycle.failureId'))
            OR (json_extract(NEW.lifecycle_json, '$.completion.kind') = 'done' AND
              json_type(NEW.lifecycle_json, '$.completion.resultDigest') IS NOT 'text')
          ))
        BEGIN SELECT RAISE(ABORT,'runs-completion-update'); END;

CREATE TRIGGER notifications_identity
        BEFORE UPDATE ON notifications
        WHEN NEW.id IS NOT OLD.id
          OR NEW.actor_id IS NOT OLD.actor_id
          OR NEW.dedupe_fingerprint IS NOT OLD.dedupe_fingerprint
          OR NEW.created_at IS NOT OLD.created_at
        BEGIN
          SELECT RAISE(ABORT,'notifications-identity');
        END;

CREATE TRIGGER notifications_monotonic
        BEFORE UPDATE OF seen_count, version ON notifications
        WHEN NEW.version <> OLD.version + 1 OR NEW.seen_count < OLD.seen_count
        BEGIN
          SELECT RAISE(ABORT,'notifications-monotonic');
        END;

CREATE TRIGGER run_requests_consume_once
        BEFORE UPDATE OF consumed_by ON "run_requests"
        WHEN OLD.consumed_by IS NOT NULL AND NEW.consumed_by IS NOT OLD.consumed_by
        BEGIN
          SELECT RAISE(ABORT,'run-requests-consume-once');
        END;`] },
  { version: 2, statements: ["CREATE INDEX timeline_confirmed_action_head_idx ON timeline_events(json_extract(payload_json,'$.payload.note.confirmedAction.workerStreamId'),cursor)"] },
  { version: 3, statements: [`PRAGMA defer_foreign_keys=ON;
CREATE TABLE worker_pools_unbounded (
 workflow TEXT PRIMARY KEY, desired_workers INTEGER NOT NULL CHECK(desired_workers>=0),
 version INTEGER NOT NULL CHECK(version>0), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, updated_at TEXT NOT NULL
) STRICT;
INSERT INTO worker_pools_unbounded SELECT * FROM worker_pools;
DROP TABLE worker_pools;
ALTER TABLE worker_pools_unbounded RENAME TO worker_pools;
CREATE TRIGGER worker_pools_retained BEFORE DELETE ON worker_pools
BEGIN SELECT RAISE(ABORT,'worker-pools-retained'); END;
PRAGMA defer_foreign_keys=OFF;`] },
  { version: 4, statements: [...WORKBOOK_LIBRARY_MIGRATION.statements, `CREATE TRIGGER artifacts_import_workbook_source BEFORE UPDATE ON artifacts
WHEN OLD.kind='imported' AND json_type(OLD.payload_json,'$.preparationJson')='text'
 AND json_extract(json_extract(NEW.payload_json,'$.preparationJson'),'$.workbookSource') IS NOT json_extract(json_extract(OLD.payload_json,'$.preparationJson'),'$.workbookSource')
BEGIN SELECT RAISE(ABORT,'imported-artifact-workbook-source-immutable'); END;`] },
  { version: 5, statements: ["UPDATE run_requests SET payload_json=json_set(payload_json, '$.workers', 'auto')"] },
  { version: 6, statements: ["UPDATE run_requests SET payload_json=json_remove(payload_json, '$.workers')"] },
  { version: 7, statements: [`CREATE TABLE database_states_bound (
 id INTEGER PRIMARY KEY CHECK(id=1), schema_version INTEGER NOT NULL CHECK(schema_version>0),
 authority_generation INTEGER NOT NULL CHECK(authority_generation>=0), updated_at TEXT NOT NULL,
 search_generation INTEGER, search_state TEXT NOT NULL CHECK(search_state IN ('unbuilt','ready','invalid')),
 installation_id TEXT NOT NULL CHECK(length(installation_id)=36), profile_id TEXT NOT NULL CHECK(length(profile_id)=36),
 CHECK(search_state<>'ready' OR search_generation=authority_generation)
) STRICT;`, "DROP TABLE database_states", "ALTER TABLE database_states_bound RENAME TO database_states",
    `CREATE TRIGGER database_states_binding_immutable BEFORE UPDATE OF installation_id,profile_id ON database_states
BEGIN SELECT RAISE(ABORT,'profile-database-binding-immutable'); END;`] },
  { version: 8, statements: [`CREATE TABLE assistant_grants (
 id TEXT PRIMARY KEY CHECK(id='current'), profile_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
 command_id TEXT NOT NULL REFERENCES commands(id), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE assistant_chats (
 id TEXT PRIMARY KEY, profile_id TEXT NOT NULL, epoch INTEGER NOT NULL CHECK(epoch>0),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, expires_at TEXT NOT NULL
) STRICT;
CREATE TABLE assistant_actions (
 id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES assistant_chats(id), command_id TEXT NOT NULL UNIQUE,
 revision INTEGER NOT NULL CHECK(revision>0), state TEXT NOT NULL CHECK(state IN ('prepared','approved','claimed','settled','unknown','cancelled')),
 payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, expires_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER assistant_chats_immutable BEFORE UPDATE ON assistant_chats
BEGIN SELECT RAISE(ABORT,'assistant-chat-immutable'); END;
CREATE TRIGGER assistant_grants_revision BEFORE UPDATE ON assistant_grants
WHEN NEW.profile_id IS NOT OLD.profile_id OR NEW.revision <> OLD.revision+1 OR NEW.command_id IS OLD.command_id
BEGIN SELECT RAISE(ABORT,'assistant-grant-revision-conflict'); END;
CREATE TRIGGER assistant_actions_transition BEFORE UPDATE ON assistant_actions
WHEN NEW.id IS NOT OLD.id OR NEW.chat_id IS NOT OLD.chat_id OR NEW.command_id IS NOT OLD.command_id
 OR NEW.created_at IS NOT OLD.created_at OR NEW.expires_at IS NOT OLD.expires_at OR NEW.revision <> OLD.revision+1
 OR json_remove(NEW.payload_json,'$.revision','$.state','$.result') IS NOT json_remove(OLD.payload_json,'$.revision','$.state','$.result')
 OR NOT ((OLD.state='prepared' AND NEW.state IN ('approved','cancelled'))
 OR (OLD.state='approved' AND NEW.state IN ('claimed','cancelled'))
 OR (OLD.state='claimed' AND NEW.state IN ('settled','unknown')) OR (OLD.state='unknown' AND NEW.state='settled'))
BEGIN SELECT RAISE(ABORT,'assistant-action-state-conflict'); END;`] },
  { version: 9, statements: [
    `CREATE TABLE assistant_model_preference (
      id TEXT PRIMARY KEY CHECK(id='current'), profile_id TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK(revision>0), command_id TEXT NOT NULL UNIQUE REFERENCES commands(id),
      audit_id TEXT NOT NULL UNIQUE REFERENCES command_audits(id), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
      updated_at TEXT NOT NULL
    ) STRICT`,
    `CREATE TRIGGER assistant_model_preference_monotonic BEFORE UPDATE ON assistant_model_preference
      WHEN NEW.id IS NOT OLD.id OR NEW.profile_id IS NOT OLD.profile_id OR NEW.revision != OLD.revision+1
        OR NEW.command_id=OLD.command_id OR NEW.audit_id=OLD.audit_id
      BEGIN SELECT RAISE(ABORT,'assistant-preference-revision-conflict'); END`,
    `CREATE TRIGGER assistant_model_preference_no_delete BEFORE DELETE ON assistant_model_preference
      BEGIN SELECT RAISE(ABORT,'assistant-preference-delete-refused'); END`,
  ] },
  { version: 10, statements: [
    "DROP TABLE explorer_overrides",
    "DROP TRIGGER command_audits_retained",
    `DELETE FROM command_audits
      WHERE json_extract(payload_json,'$.request.family')='explorer'
        AND json_extract(payload_json,'$.request.type')='apply-explorer-edit'
        AND json_extract(payload_json,'$.request.commandId')=command_id
        AND command_id IN (SELECT id FROM commands WHERE family='explorer'
          AND json_extract(request_json,'$.family')='explorer'
          AND json_extract(request_json,'$.type')='apply-explorer-edit'
          AND json_extract(request_json,'$.commandId')=id)`,
    `DELETE FROM commands WHERE family='explorer'
      AND json_extract(request_json,'$.family')='explorer'
      AND json_extract(request_json,'$.type')='apply-explorer-edit'
      AND json_extract(request_json,'$.commandId')=id`,
    `CREATE TRIGGER command_audits_retained BEFORE DELETE ON command_audits
      BEGIN SELECT RAISE(ABORT,'retained-evidence-required'); END`,
  ] },
  { version: 11, statements: [
    `UPDATE assistant_actions SET revision=revision+1,state='cancelled',
      payload_json=json_set(payload_json,'$.revision',revision+1,'$.state','cancelled')
      WHERE state IN ('prepared','approved')
      AND json_extract(payload_json,'$.binding.mode') IN ('before-submits','without-asking')`,
    `DELETE FROM assistant_grants
      WHERE json_extract(payload_json,'$.policy.mode') IN ('before-submits','without-asking')`,
  ] },
  { version: 12, statements: [
    "DROP TRIGGER artifacts_extracted_immutable",
    `UPDATE artifacts SET payload_json=json_object('binding','unbound-source','extractionId',id,'extraction',json(payload_json))
      WHERE kind='extracted'`,
    `CREATE TRIGGER artifacts_extracted_immutable BEFORE UPDATE ON artifacts
      WHEN OLD.kind='extracted'
      BEGIN SELECT RAISE(ABORT,'artifacts-extracted-immutable'); END`,
    "DROP TRIGGER artifacts_retained",
    `CREATE TRIGGER artifacts_retained BEFORE DELETE ON artifacts
      WHEN OLD.kind IN ('generated','extracted') OR (OLD.kind='imported' AND json_type(OLD.payload_json,'$.submittedJson')='text')
      BEGIN SELECT RAISE(ABORT,'artifact-evidence-retained'); END`,
  ] },
  WORKBOOK_MASTER_MIGRATION,
  EXCLUSIVE_SESSION_LEASE_MIGRATION,
  { version: 15, statements: [
    "ALTER TABLE runs ADD COLUMN pause_state TEXT CHECK(pause_state IS NULL OR pause_state IN ('requested','paused'))",
    `CREATE TRIGGER run_pause_insert BEFORE INSERT ON runs
      WHEN NEW.pause_state IS NOT json_extract(NEW.lifecycle_json,'$.pause.state')
      BEGIN SELECT RAISE(ABORT,'run-pause-authority-mismatch'); END`,
    `CREATE TRIGGER run_pause_update BEFORE UPDATE ON runs
      WHEN NEW.pause_state IS NOT json_extract(NEW.lifecycle_json,'$.pause.state')
      BEGIN SELECT RAISE(ABORT,'run-pause-authority-mismatch'); END`,
  ] },
  { version: 16, statements: [
    "DROP TRIGGER settings_snapshots_immutable",
    "DROP TRIGGER command_audits_immutable",
    PERSON_PREFERENCES_CONVERSION_MARKER,
    `CREATE TRIGGER settings_snapshots_immutable BEFORE UPDATE ON settings_snapshots
      BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END`,
    `CREATE TRIGGER command_audits_immutable BEFORE UPDATE ON command_audits
      BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END`,
  ] },
  OCR_REVIEW_MIGRATION,
  { version: 18, statements: [
    `CREATE TABLE workbook_reference_upgrade_guard (refused INTEGER CONSTRAINT workbook_reference_schema_upgrade_unproved CHECK(refused=0)) STRICT`,
    `INSERT INTO workbook_reference_upgrade_guard SELECT 1 FROM runs,json_each(runs.lifecycle_json,'$.input.workbookReferences') reference
      WHERE json_extract(reference.value,'$.schemaHash') IS NOT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.keyed}'
        AND json_extract(reference.value,'$.schemaHash') IS NOT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.all}' LIMIT 1`,
    `INSERT INTO workbook_reference_upgrade_guard SELECT 1 FROM run_requests,json_each(run_requests.payload_json,'$.planned') planned,
      json_each(planned.value,'$.workbookReferences') reference
      WHERE json_extract(reference.value,'$.schemaHash') IS NOT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.keyed}'
        AND json_extract(reference.value,'$.schemaHash') IS NOT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.all}' LIMIT 1`,
    `DROP TABLE workbook_reference_upgrade_guard`,
    ...WORKBOOK_LIBRARY_CATALOG_MIGRATION.statements,
  ] },
  { version: 19, statements: [
    `CREATE TABLE workbook_reference_upgrade_guard (refused INTEGER CONSTRAINT workbook_reference_schema_upgrade_unproved CHECK(refused=0)) STRICT`,
    `INSERT INTO workbook_reference_upgrade_guard SELECT 1 FROM runs,json_each(runs.lifecycle_json,'$.input.workbookReferences') reference
      WHERE json_extract(reference.value,'$.schemaHash') IS NOT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.keyed}'
        AND json_extract(reference.value,'$.schemaHash') IS NOT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.all}'
        AND json_extract(reference.value,'$.schemaHash') IS NOT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.namedKeyed}'
        AND json_extract(reference.value,'$.schemaHash') IS NOT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.namedAll}'
        AND json_extract(reference.value,'$.schemaHash') IS NOT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.selectedRow}' LIMIT 1`,
    `INSERT INTO workbook_reference_upgrade_guard SELECT 1 FROM run_requests,json_each(run_requests.payload_json,'$.planned') planned,
      json_each(planned.value,'$.workbookReferences') reference
      WHERE json_extract(reference.value,'$.schemaHash') IS NOT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.keyed}'
        AND json_extract(reference.value,'$.schemaHash') IS NOT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.all}'
        AND json_extract(reference.value,'$.schemaHash') IS NOT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.namedKeyed}'
        AND json_extract(reference.value,'$.schemaHash') IS NOT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.namedAll}'
        AND json_extract(reference.value,'$.schemaHash') IS NOT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.selectedRow}' LIMIT 1`,
    `DROP TABLE workbook_reference_upgrade_guard`,
  ] },
  { version: 20, statements: [
    "DROP TRIGGER runs_completion_immutable",


    "DROP TRIGGER run_receipts_no_replace", "DROP TRIGGER run_receipts_immutable", "DROP TRIGGER run_receipts_owner_delete",
    "DROP TRIGGER run_results_no_replace", "DROP TRIGGER run_results_immutable", "DROP TRIGGER run_results_owner_delete",
    "ALTER TABLE run_receipts RENAME TO previous_run_receipts",
    "ALTER TABLE run_results RENAME TO previous_run_results",
    `CREATE TABLE run_results (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), settlement_version INTEGER NOT NULL CHECK(settlement_version>0),
      terminal_run_json TEXT NOT NULL CHECK(json_valid(terminal_run_json)),
      workflow TEXT NOT NULL, attempt INTEGER NOT NULL CHECK(attempt>0), result_digest TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL, UNIQUE(run_id,settlement_version)
    ) STRICT`,
    `INSERT INTO run_results SELECT result.run_id || ':' || COALESCE(json_extract(run.lifecycle_json,'$.completion.expectedVersion')+1,json_extract(result.payload_json,'$.result.value.appliedVersion')),
      result.run_id, COALESCE(json_extract(run.lifecycle_json,'$.completion.expectedVersion')+1,json_extract(result.payload_json,'$.result.value.appliedVersion')),
      json_set(run.lifecycle_json,'$.envelope',json(run.envelope_json),'$.version',COALESCE(json_extract(run.lifecycle_json,'$.completion.expectedVersion')+1,json_extract(result.payload_json,'$.result.value.appliedVersion')),'$.updatedAt',json_extract(run.lifecycle_json,'$.lifecycle.endedAt')),
      result.workflow,result.attempt,result.result_digest,result.payload_json,result.created_at
      FROM previous_run_results result JOIN runs run ON run.id=result.run_id`,
    `CREATE TABLE run_receipts (
      id TEXT PRIMARY KEY, run_id TEXT NOT NULL, settlement_version INTEGER NOT NULL CHECK(settlement_version>0), workflow TEXT NOT NULL,
      attempt INTEGER NOT NULL CHECK(attempt>0), result TEXT NOT NULL, confidence TEXT NOT NULL,
      failure_id TEXT REFERENCES run_failures(id), payload_json TEXT NOT NULL CHECK(json_valid(payload_json)), created_at TEXT NOT NULL,
      UNIQUE(run_id,settlement_version), FOREIGN KEY(run_id,settlement_version) REFERENCES run_results(run_id,settlement_version)
    ) STRICT`,
    `INSERT INTO run_receipts SELECT receipt.id,receipt.run_id,result.settlement_version,receipt.workflow,receipt.attempt,
      receipt.result,receipt.confidence,receipt.failure_id,receipt.payload_json,receipt.created_at
      FROM previous_run_receipts receipt JOIN run_results result ON result.run_id=receipt.run_id`,
    "DROP TABLE previous_run_receipts", "DROP TABLE previous_run_results",
    `CREATE TRIGGER run_results_no_replace BEFORE INSERT ON run_results
      WHEN EXISTS(SELECT 1 FROM run_results WHERE id=NEW.id OR (run_id=NEW.run_id AND settlement_version=NEW.settlement_version))
      BEGIN SELECT RAISE(ABORT,'retained-identity-conflict'); END`,
    RUN_RESULTS_IMMUTABLE_SQL,
    `CREATE TRIGGER run_results_owner_delete BEFORE DELETE ON run_results
      WHEN NOT EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=OLD.run_id) BEGIN SELECT RAISE(ABORT,'owner-deletion-required'); END`,
    `CREATE TRIGGER run_receipts_no_replace BEFORE INSERT ON run_receipts
      WHEN EXISTS(SELECT 1 FROM run_receipts WHERE id=NEW.id OR (run_id=NEW.run_id AND settlement_version=NEW.settlement_version))
      BEGIN SELECT RAISE(ABORT,'retained-identity-conflict'); END`,
    `CREATE TRIGGER run_receipts_immutable BEFORE UPDATE ON run_receipts BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END`,
    `CREATE TRIGGER run_receipts_owner_delete BEFORE DELETE ON run_receipts
      WHEN NOT EXISTS(SELECT 1 FROM deleted_runs WHERE run_id=OLD.run_id) BEGIN SELECT RAISE(ABORT,'owner-deletion-required'); END`,
    `CREATE TRIGGER runs_completion_immutable BEFORE UPDATE ON runs
        WHEN NOT (OLD.state='terminal' AND OLD.outcome='done' AND NEW.state='queued'
          AND NEW.version=OLD.version+1 AND NEW.claim_generation=OLD.claim_generation
          AND json_type(NEW.lifecycle_json,'$.completion') IS NULL
          AND json_extract(NEW.lifecycle_json,'$.delegationRefresh.phase')='waiting'
          AND EXISTS(SELECT 1 FROM commands command JOIN run_results result ON result.run_id=OLD.id
            WHERE command.id=json_extract(NEW.lifecycle_json,'$.delegationRefresh.commandId')
              AND command.family='run-lifecycle'
              AND json_extract(command.request_json,'$.operation')='delegation-refresh'
              AND json_extract(command.request_json,'$.request.phase')='admit'
              AND json_extract(command.request_json,'$.request.runId')=OLD.id
              AND json_extract(command.request_json,'$.request.expectedVersion')=OLD.version
              AND json_extract(command.request_json,'$.request.previous.kind')='terminal'
              AND json_extract(command.request_json,'$.request.previous.appliedVersion')=result.settlement_version
              AND result.settlement_version=json_extract(OLD.lifecycle_json,'$.completion.expectedVersion')+1))
        AND ((json_type(OLD.lifecycle_json, '$.completion') IS 'object' AND (
            json_extract(NEW.lifecycle_json, '$.completion') IS NOT json_extract(OLD.lifecycle_json, '$.completion')
            OR json_extract(NEW.lifecycle_json, '$.lifecycle') IS NOT json_extract(OLD.lifecycle_json, '$.lifecycle')
            OR NEW.claim_generation IS NOT OLD.claim_generation))
          OR (json_type(OLD.lifecycle_json, '$.completion') IS NULL AND json_type(NEW.lifecycle_json, '$.completion') IS 'object' AND (
            OLD.state NOT IN ('claimed','validating','running')
            OR json_extract(NEW.lifecycle_json, '$.completion.claim.workerId') IS NOT OLD.owner_worker_id
            OR json_extract(NEW.lifecycle_json, '$.completion.claim.claimGeneration') IS NOT OLD.claim_generation
            OR json_extract(NEW.lifecycle_json, '$.completion.expectedVersion') IS NOT OLD.version
            OR NEW.version IS NOT OLD.version + 1
            OR json_extract(NEW.lifecycle_json, '$.updatedAt') IS NOT json_extract(NEW.lifecycle_json, '$.completion.authorizedAt')))
         ) BEGIN SELECT RAISE(ABORT,'runs-completion-immutable'); END;`,
  ] },
  { version: 21, statements: [
    "DROP TRIGGER runs_completion_immutable",
    `CREATE TRIGGER runs_completion_immutable BEFORE UPDATE ON runs
        WHEN NOT (OLD.state='terminal' AND OLD.outcome IN ('done','failed') AND NEW.state='queued'
          AND NEW.version=OLD.version+1 AND NEW.claim_generation=OLD.claim_generation
          AND json_type(NEW.lifecycle_json,'$.completion') IS NULL
          AND json_extract(NEW.lifecycle_json,'$.delegationRefresh.phase')='waiting'
          AND EXISTS(SELECT 1 FROM commands command JOIN run_results result ON result.run_id=OLD.id
            WHERE command.id=json_extract(NEW.lifecycle_json,'$.delegationRefresh.commandId')
              AND command.family='run-lifecycle'
              AND json_extract(command.request_json,'$.operation')='delegation-refresh'
              AND json_extract(command.request_json,'$.request.phase')='admit'
              AND json_extract(command.request_json,'$.request.runId')=OLD.id
              AND json_extract(command.request_json,'$.request.expectedVersion')=OLD.version
              AND json_extract(command.request_json,'$.request.previous.kind')='terminal'
              AND json_extract(command.request_json,'$.request.previous.appliedVersion')=result.settlement_version
              AND result.settlement_version=json_extract(OLD.lifecycle_json,'$.completion.expectedVersion')+1
              AND (OLD.outcome='done' OR (
                json_extract(result.payload_json,'$.result.value.kind')='failed-evidence'
                AND json_extract(result.payload_json,'$.result.value.authorization.failureId')=json_extract(OLD.lifecycle_json,'$.completion.failureId')
                AND json_extract(OLD.lifecycle_json,'$.completion.failureId')=json_extract(OLD.lifecycle_json,'$.lifecycle.failureId')))))
        AND ((json_type(OLD.lifecycle_json, '$.completion') IS 'object' AND (
            json_extract(NEW.lifecycle_json, '$.completion') IS NOT json_extract(OLD.lifecycle_json, '$.completion')
            OR json_extract(NEW.lifecycle_json, '$.lifecycle') IS NOT json_extract(OLD.lifecycle_json, '$.lifecycle')
            OR NEW.claim_generation IS NOT OLD.claim_generation))
          OR (json_type(OLD.lifecycle_json, '$.completion') IS NULL AND json_type(NEW.lifecycle_json, '$.completion') IS 'object' AND (
            OLD.state NOT IN ('claimed','validating','running')
            OR json_extract(NEW.lifecycle_json, '$.completion.claim.workerId') IS NOT OLD.owner_worker_id
            OR json_extract(NEW.lifecycle_json, '$.completion.claim.claimGeneration') IS NOT OLD.claim_generation
            OR json_extract(NEW.lifecycle_json, '$.completion.expectedVersion') IS NOT OLD.version
            OR NEW.version IS NOT OLD.version + 1
            OR json_extract(NEW.lifecycle_json, '$.updatedAt') IS NOT json_extract(NEW.lifecycle_json, '$.completion.authorizedAt')))
         ) BEGIN SELECT RAISE(ABORT,'runs-completion-immutable'); END;`,
  ] },
  { version: 22, statements: [
    `SELECT '${PRE_BUILD_RUN_DELETION_ID}'`,
  ] },
  { version: 23, statements: [
    "CREATE INDEX timeline_worker_claim_idx ON timeline_events(json_extract(payload_json,'$.payload.event.workerId'),cursor) WHERE kind='run.claimed'",
  ] },
  { version: WORKER_CUSTODY_SCHEMA_VERSION, statements: WORKER_CUSTODY_MIGRATION_STATEMENTS },
  { version: 25, statements: [
    `SELECT '${HISTORICAL_WORKBOOK_SCHEMA_HASHES.writeSource}'`,
    `CREATE TABLE workflow_workbook_selection_upgrade_guard (refused INTEGER CONSTRAINT workflow_workbook_selection_pending_library_operation CHECK(refused=0)) STRICT`,
    `INSERT INTO workflow_workbook_selection_upgrade_guard SELECT 1 FROM workbook_operations
      WHERE receipt_json IS NULL AND json_extract(request_json,'$.source.kind')='operator' AND substr(operation_id,1,8)='library:' LIMIT 1`,
    `DROP TABLE workflow_workbook_selection_upgrade_guard`,
    `CREATE TABLE workflow_workbook_selections (
      workflow_id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>0),
      accepted_command_id TEXT NOT NULL, used_at TEXT NOT NULL,
      payload_json TEXT NOT NULL CHECK(json_valid(payload_json))
    ) STRICT`,
  ] },
  ASSISTANT_HISTORY_MIGRATION,
  ASSISTANT_EFFORT_SCALE_MIGRATION,
  ASSISTANT_ATTACHMENTS_MIGRATION,
  ASSISTANT_GRANT_RETIREMENT_MIGRATION,
  WORKBOOK_LIBRARY_PIN_TAGS_MIGRATION,
  CHANGE_LOG_MIGRATION,
  { version: 32, statements: [
    "DROP TRIGGER settings_snapshots_immutable",
    "DROP TRIGGER command_audits_immutable",
    RUNS_NOTIFICATIONS_CONVERSION_MARKER,
    `CREATE TRIGGER settings_snapshots_immutable BEFORE UPDATE ON settings_snapshots
      BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END`,
    `CREATE TRIGGER command_audits_immutable BEFORE UPDATE ON command_audits
      BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END`,
  ] },
  COMMAND_ROW_STATE_MIGRATION,
  FAILURE_NOTE_REMOVAL_MIGRATION,
  { version: 35, statements: [
    "DROP TRIGGER settings_snapshots_immutable",
    "DROP TRIGGER command_audits_immutable",
    SEND_SHORTCUT_CONVERSION_MARKER,
    `CREATE TRIGGER settings_snapshots_immutable BEFORE UPDATE ON settings_snapshots
      BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END`,
    `CREATE TRIGGER command_audits_immutable BEFORE UPDATE ON command_audits
      BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END`,
  ] },
  WORKBOOK_LIBRARY_SYNC_STATUS_MIGRATION,
  QUERY_INDEX_MIGRATION,
  { version: WORKBOOK_PAYLOAD_MIGRATION.version, statements: [
    ...WORKBOOK_PAYLOAD_MIGRATION.statements,
    "DROP INDEX runs_queued_idx",
    ...Object.entries(SCHEMA_38_QUERY_INDEXES).map(([name, index]) => `CREATE INDEX ${name} ON ${index.on}`),
  ] },
  DEBUG_EVENTS_MIGRATION,
  LIST_INDEX_MIGRATION,
  { version: OCR_SEARCH_TERMS_SCHEMA_VERSION, statements: [OCR_SEARCH_TERMS_COLUMN_SQL, `SELECT '${OCR_SEARCH_TERMS_BACKFILL_ID}'`] },
  { version: 42, statements: [
    "DROP TRIGGER settings_snapshots_immutable",
    "DROP TRIGGER command_audits_immutable",
    PANEL_MODE_RETIREMENT_CONVERSION_MARKER,
    `CREATE TRIGGER settings_snapshots_immutable BEFORE UPDATE ON settings_snapshots
      BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END`,
    `CREATE TRIGGER command_audits_immutable BEFORE UPDATE ON command_audits
      BEGIN SELECT RAISE(ABORT,'retained-evidence-immutable'); END`,
  ] },
  { version: ASSISTANT_PHASE_ONE_SCHEMA_VERSION, statements: [
    ...ASSISTANT_M1_HISTORY_STATEMENTS,
    ...ASSISTANT_PROPOSAL_STATEMENTS,
    ...ASSISTANT_PHASE_ONE_TABLES.flatMap(changeLogTriggers),
  ] },
  { version: ASSISTANT_HISTORY_PAYLOAD_SCHEMA_VERSION, statements: ASSISTANT_HISTORY_PAYLOAD_CONVERSION_STATEMENTS },
  { version: 45, statements: settingsConversionStatements(ASSISTANT_FULL_ACCESS_CONVERSION_MARKER) },
  RUN_SEARCH_FTS_MIGRATION,
  { version: ASSISTANT_APPLIED_EDITS_SCHEMA_VERSION, statements: [
    ...ASSISTANT_APPLIED_EDITS_STATEMENTS, ...changeLogTriggers(ASSISTANT_APPLIED_EDITS_TABLE),
  ] },
  WORKBOOK_VERSION_NAMES_MIGRATION,
  { version: 49, statements: [`CREATE INDEX write_intents_activity_confirmed_idx ON write_intents(status,${ACTIVITY_CONFIRMATION_TIME_SQL})`] },
  { version: ASSISTANT_CHAIN_SCHEMA_VERSION, statements: [
    ...ASSISTANT_CHAIN_STATEMENTS,
    ...ASSISTANT_CHAIN_TABLES.flatMap(changeLogTriggers),
    ...ASSISTANT_CHAIN_OWNER_UPDATE_STATEMENTS,
  ] },
  { version: ASSISTANT_CHAIN_EXECUTION_MIGRATION.version, statements: [
    ...ASSISTANT_CHAIN_EXECUTION_MIGRATION.statements,
    ...ASSISTANT_CHAIN_PROPOSAL_STATEMENTS,
    ...changeLogTriggers("assistant_proposal_rows"),
  ] },
  { version: ASSISTANT_ATTACHMENT_LIMIT_SCHEMA_VERSION, statements: [
    ...ASSISTANT_ATTACHMENT_LIMIT_STATEMENTS,
    `CREATE INDEX attachments_conversation_idx ON ${LIST_INDEXES.attachments_conversation_idx.on}`,
    ...changeLogTriggers("assistant_attachments"),
  ] },
  { version: ASSISTANT_RUN_WATCHES_SCHEMA_VERSION, statements: [
    ...ASSISTANT_RUN_WATCHES_STATEMENTS, ...changeLogTriggers(ASSISTANT_RUN_WATCHES_TABLE),
    `SELECT '${ASSISTANT_RUN_WATCH_SEED_ID}'`,
  ] },
  { version: RUN_STATE_FACTS_SCHEMA_VERSION, statements: [
    ...RUN_STATE_FACTS_MIGRATION_STATEMENTS,
    ...changeLogTriggers("run_state_facts"),
  ] },
  { version: WATCH_LINK_CAPTURE_SCHEMA_VERSION, statements: WATCH_LINK_UPDATE_STATEMENTS },
  { version: 56, statements: ["SELECT 'assistant-turn-queue-payload:v1'"] },
  RUN_EVIDENCE_MIGRATION,
  { version: 58, statements: ["SELECT 'reused-write-checkpoint-link:v1'"] },
  WORKBOOK_NO_VERSIONS_MIGRATION,
  { version: RUN_PAUSE_ORIGIN_SCHEMA_VERSION, statements: ["DROP TRIGGER run_results_immutable", RUN_PAUSE_ORIGIN_BACKFILL_SQL, RUN_RESULTS_IMMUTABLE_SQL] },
  WORKBOOK_RUN_VERSIONS_MIGRATION,
  { version: INTEGRITY_CHECK_NOTICE_SCHEMA_VERSION, statements: [
    "DELETE FROM notification_states WHERE id='integrity-check' OR json_extract(payload_json,'$.concern')='integrity-check'",
    INTEGRITY_CHECK_NOTICES_DELETE_SQL,
  ] },
  { version: ASSISTANT_SHORTCUT_SCHEMA_VERSION, statements: settingsConversionStatements(ASSISTANT_SHORTCUT_CONVERSION_MARKER) },
  { version: QUEUE_FACTS_SCHEMA_VERSION, statements: ["SELECT 'run-state-queue-facts:v1'"] },
  WORKBOOK_GUARDS_MIGRATION,
  { version: SAVE_DECISION_INDEX_SCHEMA_VERSION, statements: [
    "CREATE INDEX commands_target_write_attempt_idx ON commands(family,json_extract(request_json,'$.target.writeAttemptId'))",
  ] },
]);

export function deriveAuthorityUpgradePlanDigest(fromSchemaVersion: number, sourceContentFingerprint: string,
  toSchemaVersion: OpenableAuthoritySchemaVersion = CURRENT_AUTHORITY_SCHEMA_VERSION): string {
  if (toSchemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION && (!isUpgradeableAuthoritySchemaVersion(toSchemaVersion)
    || !isSupportedStoppedAuthoritySchemaVersion(fromSchemaVersion) || fromSchemaVersion < 7 || fromSchemaVersion >= toSchemaVersion)) throw new Error('authority-upgrade-plan-target-unsupported');
  const statements = SQLITE_MIGRATIONS.filter(migration => migration.version > fromSchemaVersion && migration.version <= toSchemaVersion).flatMap(migration => migration.statements);
  return createHash("sha256").update(canonicalJsonStringify({ fromSchemaVersion,
    toSchemaVersion, sourceContentFingerprint, statements })).digest("hex");
}

export type MigrationTableName = AuthorityTableName | "explorer_overrides" | typeof WORKER_CUSTODY_DROPPED_TABLES[number]
  | typeof RETIRED_ASSISTANT_GRANT_TABLE | typeof RETIRED_STATE_LOG_TABLES[number] | typeof RETIRED_WORKBOOK_TABLES[number];

export function migrationTableNames(version: number): readonly MigrationTableName[] {
  const registry = AuthorityTableNameSchema.options.flatMap<MigrationTableName>(name => {
    if (version >= WORKBOOK_NO_VERSIONS_MIGRATION.version) return [name];
    if (name === "workbook_library") return [name, RETIRED_WORKBOOK_TABLES[0]];
    if (name === "workbook_library_actions") return [name, RETIRED_WORKBOOK_TABLES[1]];
    return [name];
  });
  const names = registry.flatMap<MigrationTableName>(name => {
    if (name === "worker_slots" && version < WORKER_CUSTODY_SCHEMA_VERSION) return [name, ...WORKER_CUSTODY_DROPPED_TABLES];
    if (version >= LOG_DATABASE_CUTOVER_VERSION) return [name];
    if (name === "artifacts") return [name, "timeline_events"];
    if (name === "workbook_payloads" && version >= DEBUG_EVENTS_MIGRATION.version) return [name, "debug_events"];
    return name === "run_evidence" ? [] : [name];
  });
  const tables = [...(version < 10 ? ["explorer_overrides" as const] : []), ...names.filter(name => (version >= 4
    || (name !== "workbook_library" && name !== "workbook_library_history"))
    && (version >= 8 || !name.startsWith("assistant_"))
    && (version >= 9 || name !== "assistant_model_preference")
    && (version >= 26 || (name !== "assistant_conversations" && name !== "assistant_messages"))
    && (version >= 28 || name !== "assistant_attachments")
    && (version >= ASSISTANT_PHASE_ONE_SCHEMA_VERSION || !ASSISTANT_PHASE_ONE_TABLES.some(table => table === name))
    && (version >= ASSISTANT_APPLIED_EDITS_SCHEMA_VERSION || name !== ASSISTANT_APPLIED_EDITS_TABLE)
    && (version >= ASSISTANT_CHAIN_SCHEMA_VERSION || !ASSISTANT_CHAIN_TABLES.some(table => table === name))
    && (version >= ASSISTANT_RUN_WATCHES_SCHEMA_VERSION || name !== ASSISTANT_RUN_WATCHES_TABLE)
    && (version >= RUN_STATE_FACTS_SCHEMA_VERSION || name !== "run_state_facts")
    && (version >= 14 || name !== "exclusive_session_leases")
    && (version >= 17 || !name.startsWith("ocr_"))
    && (version >= 25 || name !== "workflow_workbook_selections")
    && (version >= WORKBOOK_PAYLOAD_MIGRATION.version || name !== "workbook_payloads")
    && (version >= WORKBOOK_RUN_VERSIONS_MIGRATION.version || name !== "workbook_run_versions")
    && (version >= 18 || !["workbook_library_state", "workbook_library_actions", "workbook_library_snapshots"].includes(name))
    && (version >= 13 || !["workbook_creations", "workbook_types", "workbook_operations"].includes(name)))];
  if (version < 8 || version >= 29) return tables;
  const at = tables.indexOf("settings") + 1;
  return [...tables.slice(0, at), RETIRED_ASSISTANT_GRANT_TABLE, ...tables.slice(at)];
}

export function auditMigrationTableCoverage(): readonly string[] {
  const statements = [...SQLITE_MIGRATIONS[0].statements, ...WORKBOOK_LIBRARY_MIGRATION.statements, ...SQLITE_MIGRATIONS.filter(migration => migration.version >= 8).flatMap(migration => migration.statements)];
  const names = new Set<string>();
  for (const statement of statements) for (const match of statement.matchAll(/(CREATE|DROP) TABLE ([a-z_]+)|ALTER TABLE ([a-z_]+) RENAME TO ([a-z_]+)/gu)) {
    if (match[3]) { names.delete(match[3]); names.add(match[4]); }
    else if (match[1] === "CREATE") names.add(match[2]);
    else names.delete(match[2]);
  }
  const registered = AUTHORITY_TABLE_REGISTRY.map(({ name }) => name);
  return [
    ...registered.filter(name => !names.has(name)).map(name => `registered table ${name} has no DDL`),
    ...[...names].filter(name => !registered.some(registeredName => registeredName === name) && !AUTHORITY_DERIVED_TABLES.some(derived => derived === name))
      .map(name => `DDL table ${name} is not registered`),
  ];
}

export function tableClassification(name: TableName): TableSpec["classification"] {
  const spec = AUTHORITY_TABLE_REGISTRY.find(entry => entry.name === name);
  if (spec === undefined) throw new Error(`table ${name} has no authority classification`);
  return spec.classification;
}

type RecoveryReader = {
  prepare(sql: string): {
    all(...values: (string | number)[]): readonly Record<string, unknown>[];
    get(...values: (string | number)[]): Record<string, unknown> | undefined;
  };
};

export const crashRecoveryReads = {
  auditPayloadsWithOutcome(connection: RecoveryReader, commandId: string) {
    return connection.prepare(`SELECT a.id, a.created_at, a.code, a.payload_json, c.outcome_json
    FROM command_audits a JOIN commands c ON c.id=a.command_id WHERE a.command_id=? LIMIT 2`).all(commandId);
  },
  claimThroughLatest(connection: RecoveryReader, runId: string, generation: number) {
    return connection.prepare(`WITH history AS (
      SELECT c.id, json_extract(c.request_json,'$.operation') AS operation,
        json_extract(c.outcome_json,'$.result.appliedVersion') AS version
      FROM run_references r CROSS JOIN commands c ON c.id=json_extract(r.row_key,'$[0]')
      WHERE r.run_id=? AND r.table_name='commands' AND c.family='run-lifecycle'
        AND (c.target_id=r.run_id OR json_extract(c.outcome_json,'$.result.runId')=r.run_id)
    ), acquisition AS (
      SELECT max(version) AS claimed FROM history WHERE operation='claim-next' HAVING count(*)=?
    )
    SELECT c.* FROM acquisition CROSS JOIN history h CROSS JOIN commands c ON c.id=h.id
    WHERE h.version>=acquisition.claimed
    ORDER BY h.version, CASE WHEN h.operation='pause' AND json_extract(c.request_json,'$.request.expectedVersion')=h.version THEN 1 ELSE 0 END`).all(runId, generation);
  },
  hasAttemptingPark(database: RecoveryReader) {
    return database.prepare(`SELECT 1 FROM write_intents AS intent JOIN runs ON runs.id=intent.run_id
      WHERE intent.status='attempting' AND runs.state='parked-write' LIMIT 1`).get() !== undefined;
  },
};

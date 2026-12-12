import { emptyCounts, expectStatement, type ReadCounts } from "../../../support/helpers/backend/sqlite-read-counts.js";
import { statementKeys as sql } from "../../../support/helpers/backend/sqlite-statement-keys.js";

const widths = {
  assistant_model_preference: 7, database_states: 8, database_upgrades: 6, settings_snapshots: 5, commands: 11,
  command_audits: 5, settings: 7, assistant_chats: 6, assistant_actions: 8, assistant_conversations: 11,
  assistant_messages: 13, assistant_attachments: 11, run_batches: 7, deleted_runs: 11, runs: 28, run_requests: 8,
  run_delegations: 4, delegation_dependencies: 5, run_checkpoints: 10, gate_results: 6, run_results: 9,
  run_failures: 8, run_receipts: 10, write_intents: 11, write_attempts: 6, worker_pools: 6, worker_slots: 8,
  auth_leases: 9, exclusive_session_leases: 7, ocr_review_revisions: 6, ocr_source_uploads: 3, ocr_approved_snapshots: 5,
  notifications: 11, notification_states: 3, artifacts: 16, diagnostic_snapshots: 9, diagnostic_files: 8, dryrun_results: 12,
  run_search: 22, workflow_workbook_selections: 5, workbook_creations: 2, workbook_types: 2, workbook_operations: 6,
  workbook_library: 8, workbook_library_state: 3, workbook_library_actions: 5, workbook_payloads: 2, workbook_run_versions: 2,
  assistant_proposals: 9, assistant_proposal_rows: 6, assistant_session_claims: 8, assistant_applied_edits: 4, assistant_chains: 6,
  assistant_chain_steps: 10, assistant_run_watches: 10, run_state_facts: 5, run_evidence: 15,
};

function scans(b: ReadCounts) {
  const keys: Record<string, string> = {
    deleted_runs: "run_id", run_search: "run_id", worker_pools: "workflow", workflow_workbook_selections: "workflow_id",
    workbook_operations: "sequence", workbook_payloads: "digest", auth_leases: "credential_key", assistant_session_claims: "action_id",
    run_state_facts: "cursor", run_evidence: "cursor",
  };
  for (const [table, width] of Object.entries(widths)) {
    expectStatement(b, `SELECT * FROM ${table} ORDER BY ${keys[table] ?? "id"}`, { [table]: width });
  }
}

function invariants(b: ReadCounts) {
  expectStatement(b, sql.runOwnerExclusivity, { runs: 1, deleted_runs: 1 });
  expectStatement(b, sql.runCompletionRevisions, { runs: 10, run_references: 3, command_audits: 11 });
  expectStatement(b, sql.runCompletionConsequences, { runs: 31, run_results: 15, run_failures: 7 });
  expectStatement(b, sql.finalRunsBindResultOwner, { runs: 15, run_results: 13 });
  expectStatement(b, sql.failedRunsBindFailure, { runs: 5, run_failures: 2 });
  expectStatement(b, sql.failuresBindFailedRun, { runs: 2, run_failures: 4, run_results: 8 });
  expectStatement(b, sql.failureIdentityMatchesRun, { runs: 7, run_failures: 4 });
  expectStatement(b, sql.runResultIdentityMatchesRun, { runs: 13, run_results: 7 });
  expectStatement(b, sql.resultsBindTerminalRun, { runs: 1, run_results: 9 });
  expectStatement(b, sql.workerOwnsAtMostOneActiveRun, { runs: 3 });
  expectStatement(b, sql.diagnosticAttachmentBindsItsBundle, { diagnostic_files: 10, diagnostic_snapshots: 2 });
  expectStatement(b, sql.diagnosticBundleAttachmentsAreIndexed, { diagnostic_files: 1, diagnostic_snapshots: 2 });
  expectStatement(b, sql.startedDryRunScenarioResultBindsRun, { dryrun_results: 5, runs: 7 });
  expectStatement(b, sql.attemptingWriteHasCurrentAttempt, { write_intents: 4, write_attempts: 3 });
  expectStatement(b, "SELECT id, request_json, parent_id FROM commands ORDER BY id", { commands: 4 });
}

function coverage(b: ReadCounts, n: number) {
  expectStatement(b, "SELECT 1 FROM runs r LEFT JOIN run_search s ON s.run_id=r.id WHERE s.run_id IS NULL LIMIT 1", { runs: 1, run_search: 2 });
  expectStatement(b, "SELECT 1 FROM run_search s LEFT JOIN runs r ON r.id=s.run_id WHERE r.id IS NULL LIMIT 1", { runs: 2, run_search: 1 });
  expectStatement(b, "SELECT * FROM run_search ORDER BY run_id", { run_search: 22 });
  if (!n) return;
  const times = [1, n] as const;
  expectStatement(b, "SELECT * FROM runs WHERE id=?", { runs: 29 }, times);
  expectStatement(b, "SELECT * FROM run_state_facts WHERE run_id=? AND kind='admitted'", { run_state_facts: 7 }, times);
  expectStatement(b, sql.actor, { command_audits: 6, run_references: 3, json_each: 2 }, times);
  expectStatement(b, "SELECT payload_json FROM run_failures WHERE run_id=?", { run_failures: 2 }, times);
  expectStatement(b, sql.coverageReceipt, { run_receipts: 3, run_results: 14, runs: 13 }, times);
  expectStatement(b, "SELECT 1 FROM diagnostic_snapshots WHERE run_id=? LIMIT 1", { diagnostic_snapshots: 1 }, times);
  expectStatement(b, sql.ocr, { ocr_review_revisions: 5, runs: 10 }, times);
}

function metadata(b: ReadCounts) {
  for (const name of ["application_id", "foreign_keys", "page_count", "quick_check(1)", "foreign_key_check"]) {
    expectStatement(b, "PRAGMA " + name, {});
  }
  expectStatement(b, "PRAGMA user_version", {}, 8);
  expectStatement(b, sql.schema, { sqlite_master: 8 });
  expectStatement(b, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name", { sqlite_master: 4 });
  expectStatement(b, sql.metadata, { database_states: 6 });
  expectStatement(b, sql.pendingCommands, { commands: 2, command_audits: 1 });
  expectStatement(b, sql.unresolvedWriteIntents, { write_intents: 1 });
  expectStatement(b, sql.artifactOutbox, { artifacts: 2, json_each: 1 });
  expectStatement(b, "SELECT v FROM run_search_fts_config WHERE k='secure-delete'", { run_search_fts_config: 2 });
  expectStatement(b, sql.fts, { run_search: 7, run_search_fts: 8, run_search_fts_config: 2 });
}

export function startupBudget(rows: number, ready: boolean, audits: number) {
  const b = emptyCounts();
  scans(b);
  metadata(b);
  invariants(b);
  if (ready) coverage(b, rows);
  expectStatement(b, "SELECT outcome_json FROM commands WHERE id=?", { commands: 2 }, [1, audits]);
  expectStatement(b, "SELECT search_state FROM database_states WHERE id=1", { database_states: 2 }, 1 + (ready ? rows : 0));
  expectStatement(b, "SELECT * FROM runs WHERE id = ?", { runs: 29 }, rows);
  expectStatement(b, "SELECT * FROM runs WHERE id=?", { runs: 29 }, rows);
  expectStatement(b, "SELECT * FROM run_failures WHERE id=?", { run_failures: 9 }, rows);
  expectStatement(b, "SELECT 1 FROM run_results WHERE run_id=? AND settlement_version<? LIMIT 1", { run_results: 2 }, rows);
  expectStatement(b, "SELECT * FROM settings WHERE id='current'", { settings: 8 }, 2);
  expectStatement(b, "SELECT * FROM commands WHERE id=?", { commands: 12 }, 2);
  expectStatement(b, "SELECT * FROM command_audits WHERE id=?", { command_audits: 6 }, 2);
  expectStatement(b, "SELECT payload_json FROM settings_snapshots WHERE id=?", { settings_snapshots: 2 }, 2);
  expectStatement(b, "SELECT * FROM assistant_model_preference WHERE id='current'", { assistant_model_preference: 8 });
  expectStatement(b, sql.preference, { commands: 5, command_audits: 2 });
  expectStatement(b, sql.references, { commands: 12, command_audits: 6, workbook_operations: 12, write_intents: 6, json_tree: 36, run_references: 6 });
  expectStatement(b, "SELECT id,actor_id,payload_json,publications_json FROM notifications ORDER BY created_at,id", { notifications: 6 });
  expectStatement(b, "SELECT * FROM notification_states", { notification_states: 3 });
  expectStatement(b, "SELECT authority_generation,search_generation,search_state FROM database_states WHERE id=1", { database_states: 4 });
  return b;
}

export function startupValidations(fixture: {
  rows: number; indexed: number; commands: number; audits: number; native: number; objects: number; tables: number;
  slots: number; facts: number; indexedAdmissions: number; notifications: number; health: number; evidence: number;
}) {
  const { rows, indexed, commands, audits, native, objects, tables, slots, facts, notifications, health, evidence } = fixture;
  const parse = {
    pragma: 9, user_version: 1, quick_check: 1, page_count: 1, count: 17,
    "type,name,table,sql": objects, name: tables,
    "schema_version,authority_generation,updated_at,installation_id,profile_id": 1,
    "id,schema_version,authority_generation,updated_at,search_generation,search_state,installation_id,profile_id": 1,
    "authority_generation,search_generation,search_state": 1,
    "id,revision,snapshot_id,command_id,audit_id,payload_json,updated_at": 2,
    "id,workflow,ordinal,pool_index,paused,retired_at,created_at,updated_at": slots,
    "id,family,actor_id,parent_id,target_id,request_digest,request_json,state,outcome_json,created_at,updated_at": commands + 2,
    "id,request_json,parent_id": commands, outcome_json: audits, payload_json: 2 + indexed, search_state: 1 + indexed,
    "id,actor_id,payload_json,publications_json": notifications, "id,payload_json,updated_at": health,
    "cursor,run_id,payload_json,kind,worker_id": facts + fixture.indexedAdmissions, run_id: indexed,
    "run_id,workflow,trace,local_day,state,shape,dry_run,enqueued_ms,subject,actor_id,descriptor_version,failure_code,has_receipt,has_diagnostic,systems_json,source_version,declaration_json,actor_source_json,metadata_json,created_at,updated_at,ocr_subject_terms": 3 * indexed,
    "run_id,settlement_version,terminal_run_json": 2 * rows, settlement_version: rows,
    run: rows * 3 + indexed, native: native + 2 + rows * 4,
  };
  const safeParse = evidence ? {
    "cursor,id,workflow,run_id,worker_id,retention_date,retention_class,payload_json,kind,occurred_at,recorded_at,operation_id,operation_generation,confirmed_at,system": evidence,
  } : {};
  return { parse: Object.fromEntries(Object.entries(parse).filter(([, n]) => n > 0)), safeParse };
}

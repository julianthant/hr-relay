import type { RunRecord } from "../../../models/run/record.js";
import { authorityContentFingerprint, checkSqliteIntegrity, inspectNativeAuthority, upgradeInspections } from "./authority-inspection.js";
import { CheckpointDigestMismatch, admittedDamage, proveCheckpointDamage, type CheckpointDamage } from "./native-record-row.js";
import { isAuthorityInspectionIntegrityFailure, RunUnreadableError } from "./authority-errors.js";
import { changeLogHighWater, readAuthorityChanges } from "./authority-change-admission.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "./migrations.js";
import { WriteIntentRecordSchema } from "../../../rules/write-safety/write-safety.js";
import { containsReference } from "./native-run-deletion.js";
import { collectTerminalEvidence, emptyTerminalEvidence, isTerminalChainTable, proveOwnTerminalChain, terminalChainKey, type TerminalEvidence } from "./authority-run-damage-terminal.js";

type Database = Parameters<typeof inspectNativeAuthority>[0];
type Owner = CheckpointDamage["owner"];
type Row = Record<string, unknown>;

function digestFailure(error: unknown): CheckpointDigestMismatch | undefined {
  if (error instanceof CheckpointDigestMismatch) return error;
  if (error instanceof Error && error.cause instanceof CheckpointDigestMismatch) return error.cause;
  return undefined;
}

function independentRun(row: Row, owner: Owner) {
  const sameItem = row.workflow === owner.workflowId && row.item_id === owner.itemId;
  if (row.id !== owner.runId) {
    if (sameItem || row.parent_id === owner.runId) throw new Error("checkpoint-damage-shared-run");
    return false;
  }
  if (!sameItem || row.state !== "terminal" || row.parent_id !== null || row.attempt !== owner.attempt
    || typeof row.claim_generation !== "number" || row.claim_generation < owner.claimGeneration)
    throw new Error("checkpoint-damage-owner-unproved");
  return true;
}

function dependsOnCheckpoint(table: string, row: Row, value: string, owners: readonly Owner[]) {
  const { runId } = owners[0];
  const evidence: unknown = JSON.parse(value);
  if (table === "run_delegations" || table === "delegation_dependencies") return JSON.stringify(evidence).includes(runId);
  if (table === "run_checkpoints" && row.run_id === runId && evidence && typeof evidence === "object")
    return Object.values(evidence).some((item: unknown) => containsReference(item, owners, runId, row.node_id));
  return containsReference(evidence, owners, runId, row.node_id);
}

function sharesWriteItem(row: Row, owner: Owner) {
  if (typeof row.payload_json !== "string") throw new Error("checkpoint-damage-write-unreadable");
  const intent = WriteIntentRecordSchema.parse(JSON.parse(row.payload_json));
  return intent.workflowId === owner.workflowId && intent.itemId === owner.itemId;
}

function independentRow(table: string, row: Row, owners: readonly Owner[], deferrable: boolean) {
  const { runId } = owners[0];
  if (table === "write_intents" && sharesWriteItem(row, owners[0])) throw new Error("checkpoint-damage-write-linked");
  if (row.parent_run_id === runId || (row.run_id === runId && (table === "write_intents" || table === "write_attempts")))
    throw new Error("checkpoint-damage-dependent-run");
  if (table === "run_evidence" && row.kind === "checkpoint-recorded" && row.run_id === runId) return true;
  if (!namesCheckpoint(table, row, owners)) return true;
  if (deferrable && isTerminalChainTable(table)) return false;
  throw new Error("checkpoint-damage-dependent-evidence");
}

function namesCheckpoint(table: string, row: Row, owners: readonly Owner[]) {
  const { runId } = owners[0];
  return Object.entries(row).some(([column, value]) => typeof value === "string" && column.endsWith("_json")
    && (value.includes(runId) || value.includes("\\u")) && dependsOnCheckpoint(table, row, value, owners));
}

function admitTerminalChain(evidence: TerminalEvidence, owner: Owner | undefined, deferred: readonly (readonly [string, Row])[]) {
  if (owner === undefined || !deferred.length) return "none";
  for (const [table, row] of deferred) if (table === "command_audits") evidence.audits.push(row);
  const chain = proveOwnTerminalChain(evidence, owner);
  if (deferred.some(([table, row]) => !chain.keys.has(terminalChainKey(table, row)))) throw new Error("checkpoint-damage-dependent-evidence");
  return chain.identity;
}

function proveIsolation(database: Database, damage: CheckpointDamage) {
  const owners = [...damage.rows.values()];
  if (!owners.length) throw new Error("checkpoint-damage-not-reproduced");
  const single = owners.length === 1 ? owners[0] : undefined;
  const evidence = emptyTerminalEvidence(), deferred: (readonly [string, Row])[] = [];
  let table = "", found = false;
  authorityContentFingerprint(database, undefined, {
    table(name) { table = name; },
    row(row) {
      if (table === "runs" && owners.every(owner => independentRun(row, owner))) found = true;
      if (table === "deleted_runs" && row.workflow === damage.owner.workflowId && row.item_id === damage.owner.itemId)
        throw new Error("checkpoint-damage-shared-item");
      if (single !== undefined) collectTerminalEvidence(evidence, single, table, row);
      if (!independentRow(table, row, owners, single !== undefined)) deferred.push([table, row]);
      return "";
    },
  });
  if (!found) throw new Error("checkpoint-damage-run-missing");
  damage.terminal = admitTerminalChain(evidence, single, deferred);
}

function prove(database: Database, owner: Owner, writable: boolean) {
  if (!database.isTransaction) throw new Error("checkpoint-damage-snapshot-required");
  const previous = admittedDamage(database);
  checkSqliteIntegrity(database, true);
  const result = proveCheckpointDamage(database, owner, damage => {
    const inspection = upgradeInspections.exit(() => inspectNativeAuthority(database, CURRENT_AUTHORITY_SCHEMA_VERSION, writable));
    if (previous && (previous.rows.size !== damage.rows.size || [...damage.rows.keys()].some(key => !previous.rows.has(key))))
      throw new Error("checkpoint-damage-changed");
    proveIsolation(database, damage);
    if (previous && previous.terminal !== damage.terminal) throw new Error("checkpoint-damage-changed");
    return inspection;
  });
  return { kind: "confined" as const, runId: owner.runId, result };
}

export function inspectRunDamage<T>(database: Database, inspect: () => T, writable = false) {
  try {
    const previous = admittedDamage(database);
    if (previous) return prove(database, previous.owner, writable);
    try { return { kind: "intact" as const, result: inspect() }; }
    catch (error) {
      const mismatch = digestFailure(error);
      if (!mismatch) throw error;
      return prove(database, mismatch.owner, writable);
    }
  } catch (error) {
    if (!isAuthorityInspectionIntegrityFailure(error)) throw error;
    return { kind: "corrupt" as const, error };
  }
}

export function inspectServingImage(database: Database) {
  const checked = inspectRunDamage(database, () => inspectNativeAuthority(database));
  if (checked.kind === "corrupt") throw checked.error;
  return checked.result;
}

export function assertRunReadable(database: Database, runId: unknown, record?: RunRecord) {
  const damage = admittedDamage(database);
  if (damage && damage.owner.runId === runId) throw new RunUnreadableError(record);
}

export function reproveDamage(database: Database, cursor?: number) {
  const damage = admittedDamage(database);
  if (!damage) return;
  if (cursor !== undefined) {
    const changes = readAuthorityChanges(database, cursor);
    if (changes.length !== changeLogHighWater(database) - cursor
      || changes.some(change => change.table !== "run_search" && change.keys.includes(`run:${damage.owner.runId}`))) throw new RunUnreadableError();
  }
  inspectServingImage(database);
}

export function damageCursor(database: Database) {
  return admittedDamage(database) && changeLogHighWater(database);
}

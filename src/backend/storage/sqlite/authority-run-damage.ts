import { authorityContentFingerprint, checkSqliteIntegrity, inspectNativeAuthority, upgradeInspections } from "./authority-inspection.js";
import { CheckpointDigestMismatch, admittedDamage, proveCheckpointDamage, type CheckpointDamage } from "./native-record-row.js";
import { RunUnreadableError } from "./authority-errors.js";
import { changeLogHighWater, readAuthorityChanges } from "./authority-change-admission.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "./migrations.js";
import { WriteIntentRecordSchema } from "../../../rules/write-safety/write-safety.js";
import { containsReference } from "./native-run-deletion.js";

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

function retainedEvidence(table: string, row: Row, value: string, runId: string) {
  const parsed: unknown = JSON.parse(value);
  if (table === "run_checkpoints" && row.run_id === runId && parsed && typeof parsed === "object") return Object.values(parsed);
  return parsed;
}

function dependsOnCheckpoint(table: string, evidence: unknown, owners: readonly Owner[], node: unknown) {
  const { runId } = owners[0];
  if (table === "run_delegations" || table === "delegation_dependencies") return JSON.stringify(evidence).includes(runId);
  return containsReference(evidence, owners, runId, node);
}

function sharesWriteItem(row: Row, owner: Owner) {
  if (typeof row.payload_json !== "string") throw new Error("checkpoint-damage-write-unreadable");
  const intent = WriteIntentRecordSchema.parse(JSON.parse(row.payload_json));
  return intent.workflowId === owner.workflowId && intent.itemId === owner.itemId;
}

function assertIndependentRow(table: string, row: Row, owners: readonly Owner[]) {
  const { runId } = owners[0];
  if (table === "write_intents" && sharesWriteItem(row, owners[0])) throw new Error("checkpoint-damage-write-linked");
  if (row.parent_run_id === runId || (row.run_id === runId && (table === "write_intents" || table === "write_attempts")))
    throw new Error("checkpoint-damage-dependent-run");
  if (table === "run_evidence" && row.kind === "checkpoint-recorded" && row.run_id === runId) return;
  assertNoCheckpointReferences(table, row, owners);
}

function assertNoCheckpointReferences(table: string, row: Row, owners: readonly Owner[]) {
  const { runId } = owners[0];
  for (const [column, value] of Object.entries(row)) {
    if (typeof value !== "string" || !column.endsWith("_json")) continue;
    if (!value.includes(runId) && !value.includes("\\u")) continue;
    const evidence = retainedEvidence(table, row, value, runId);
    if (dependsOnCheckpoint(table, evidence, owners, row.node_id))
      throw new Error("checkpoint-damage-dependent-evidence");
  }
}

function proveIsolation(database: Database, damage: CheckpointDamage) {
  const owners = [...damage.rows.values()];
  if (!owners.length) throw new Error("checkpoint-damage-not-reproduced");
  let table = "", found = false;
  authorityContentFingerprint(database, undefined, {
    table(name) { table = name; },
    row(row) {
      if (table === "runs" && owners.every(owner => independentRun(row, owner))) found = true;
      if (table === "deleted_runs" && row.workflow === damage.owner.workflowId && row.item_id === damage.owner.itemId)
        throw new Error("checkpoint-damage-shared-item");
      assertIndependentRow(table, row, owners);
      return "";
    },
  });
  if (!found) throw new Error("checkpoint-damage-run-missing");
}

function prove(database: Database, owner: Owner, writable: boolean) {
  if (!database.isTransaction) throw new Error("checkpoint-damage-snapshot-required");
  checkSqliteIntegrity(database, true);
  return proveCheckpointDamage(database, owner, damage => {
    const inspection = upgradeInspections.exit(() => inspectNativeAuthority(database, CURRENT_AUTHORITY_SCHEMA_VERSION, writable));
    proveIsolation(database, damage);
    return inspection;
  });
}

export function inspectRunDamage(database: Database, error: unknown, writable = false) {
  const mismatch = digestFailure(error);
  if (!mismatch) throw error;
  return prove(database, mismatch.owner, writable);
}

export function inspectServingImage(database: Database) {
  try { return inspectNativeAuthority(database); }
  catch (error) { return inspectRunDamage(database, error); }
}

export function assertRunReadable(database: Database, runId: unknown) {
  const damage = admittedDamage(database);
  if (damage && damage.owner.runId === runId) throw new RunUnreadableError();
}

export function reproveDamage(database: Database, cursor?: number) {
  const damage = admittedDamage(database);
  if (!damage) return;
  if (cursor !== undefined) {
    const changes = readAuthorityChanges(database, cursor);
    if (changes.length !== changeLogHighWater(database) - cursor
      || changes.some(change => change.keys.includes(`run:${damage.owner.runId}`))) throw new RunUnreadableError();
  }
  prove(database, damage.owner, false);
}

export function damageCursor(database: Database) {
  return admittedDamage(database) && changeLogHighWater(database);
}

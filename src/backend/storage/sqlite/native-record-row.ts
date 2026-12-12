import { createNativeRecordReadMemo } from "./run-record-row.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, LIST_INDEX_SCHEMA_VERSION } from "./migrations.js";
import { runSettlementContext } from "./run-settlement-row.js";
import { nativeAuditInspection } from "./command-record-row.js";
import { confirmationPublicationFromRow } from "../../../models/events/confirmed-operation.js";
import { WriteIntentRecordSchema } from "../../../rules/write-safety/write-safety.js";
import { notificationHealthSchemaForVersion, validateNotificationPublicationArray } from "./notification-publications.js";
import { z } from "zod";
import { RunCheckpointRecordSchema, checkpointRecordKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { NotificationRecordSchema, type NotificationRecord } from "../../../models/notifications/notifications.js";
import { deriveCheckpointOutputDigest } from "../../../models/run/result.js";
import { AUTHORITY_RECORD_SCHEMA_REGISTRY } from "./storage-records.js";
import type { FailureRecord } from "../../../models/trust/failure.js";
import { FailureResolutionSchema } from "../../../models/trust/failure-resolution.js";
import { type AuthorityTableName } from "../../../models/config/authority.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { FingerprintSchema } from "../../../rules/identity/ids.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";

export function initialFailureColumns(record: FailureRecord) {
  return { id: record.failureId, run_id: record.runId, fingerprint: record.fingerprint, code: record.code,
    resolution_json: '{"status":"unresolved","version":1}', resolution_version: 1,
    payload_json: canonicalJsonStringify(record), created_at: record.occurredAt };
}

export function initialNotificationColumns(record: NotificationRecord) {
  return { id: record.notificationId, actor_id: record.actorId, dedupe_fingerprint: record.dedupeFingerprint,
    status: record.status, seen_count: record.count, version: record.version,
    run_id: record.links.find(link => "runId" in link)?.runId ?? null, payload_json: canonicalJsonStringify(record),
    publications_json: "[]", created_at: record.createdAt, updated_at: record.updatedAt };
}

const FieldValueSchema = z.union([z.string(), z.number()]);
const readNativeRecord = createNativeRecordReadMemo<unknown>();
const RowSchema = z.record(z.string(), z.union([z.string(),z.number(),z.null()]));
const ValueObjectSchema = z.record(z.string(), z.unknown());
const fields = {
  workflow_workbook_selections: {workflow_id:"workflowId",revision:"revision",accepted_command_id:"acceptedCommandId",used_at:"usedAt"},
  ocr_source_uploads: {id:"artifact.id",created_at:"uploadedAt"},
  ocr_review_revisions: {id:"id",run_id:"sourceRunId",revision:"revision",command_id:"origin.commandId",created_at:"createdAt"},
  ocr_approved_snapshots: {id:"snapshotId",run_id:"sourceRunId",revision:"revision",created_at:"approvedAt"},
  assistant_model_preference: {id:"id",profile_id:"profileId",revision:"revision",command_id:"commandId",audit_id:"auditId",updated_at:"updatedAt"},
  assistant_chats: {id:"id",profile_id:"profileId",epoch:"epoch",created_at:"createdAt",expires_at:"expiresAt"},
  assistant_actions: {id:"id",chat_id:"chatId",command_id:"command.commandId",revision:"revision",state:"state",created_at:"createdAt",expires_at:"expiresAt"},
  database_upgrades: {id:"recordKey",upgrade_id:"upgradeId",phase:"phase",backup_digest:"backup.sha256",created_at:"recordedAt"},
  settings_snapshots: {id:"configSnapshotId",revision:"revision",fingerprint:"fingerprint",captured_at:"capturedAt"},
  command_audits: {id:"auditId",command_id:"request.commandId",code:"result.code",created_at:"completedAt"},
  run_batches: {id:"sessionId",workflow:"workflow",started_at:"startedAt",group_in_queue:"groupInQueue",version:"version",created_at:"createdAt"},
  run_requests: {id:"startPlanId",workflow:"workflowId",actor_id:"plannedBy",consumed_by:"consumedBy.commandId",expires_at:"expiresAt",version:"version",created_at:"createdAt"},
  run_delegations: {id:"manifestId",parent_run_id:"parentRunId",created_at:"createdAt"},
  delegation_dependencies: {id:"dependencyId",delegation_id:"manifestId",created_at:"createdAt"},
  run_checkpoints: {run_id:"runId",workflow:"workflowId",item_id:"itemId",node_id:"nodeId",attempt:"attempt",claim_generation:"claimGeneration",created_at:"writtenAt"},
  gate_results: {run_id:"runId",node_id:"nodeId",gate_id:"gateId",created_at:"resolvedAt"},
  run_results: {run_id:"runId",workflow:"workflowId",attempt:"attempt",result_digest:"resultDigest",created_at:"createdAt"},
  run_failures: {id:"failureId",run_id:"runId",fingerprint:"fingerprint",code:"code",created_at:"occurredAt"},
  run_receipts: {id:"receiptId",run_id:"runId",workflow:"workflowId",attempt:"attempt",result:"result",confidence:"confidence",failure_id:"failure.value",created_at:"generatedAt"},
  write_intents: {id:"writeIntentId",system:"system",idempotency_key:"idempotencyKey",idempotency_key_digest:"idempotencyKeyDigest",status:"status",generation:"generation",run_id:"runId",created_at:"createdAt",updated_at:"updatedAt"},
  write_attempts: {id:"writeAttemptId",intent_id:"writeIntentId",generation:"generation",run_id:"runId",created_at:"recordedAt"},
  worker_pools: {workflow:"workflow",desired_workers:"desiredWorkers",version:"version",created_at:"createdAt",updated_at:"updatedAt"},
  auth_leases: {credential_key:"credentialKey",generation:"generation",holder_worker_id:"holder.workerId",holder_system:"holder.system",state:"state",expires_at:"expiresAt",version:"version",updated_at:"updatedAt"},
  notifications: {id:"notificationId",actor_id:"actorId",dedupe_fingerprint:"dedupeFingerprint",status:"status",seen_count:"count",version:"version",created_at:"createdAt",updated_at:"updatedAt"},
  notification_states: {id:"concern",updated_at:"observedAt"},
  diagnostic_snapshots: {id:"bundleId",run_id:"runId",origin_kind:"origin.kind",failure_id:"origin.failureId",content_digest:"contentDigest",retention_kind:"retention.kind",purge_after:"retention.purgeAfter",created_at:"createdAt"},
  diagnostic_files: {snapshot_id:"bundleId",artifact_id:"attachment.artifactId",kind:"attachment.kind",digest:"attachment.digest",sensitivity:"attachment.sensitivity",created_at:"createdAt"},
  dryrun_results: {id:"resultId",scenario_id:"scenarioId",workflow:"workflow",subject_label:"subjectLabel",manifest_digest:"manifestDigest",verdict:"verdict",execution_state:"execution.state",run_id:"execution.runId",trace_id:"execution.traceId",wall_time_ms:"wallTimeMs",created_at:"recordedAt"},
} as const;
export type NativeOrdinaryTable = keyof typeof fields;
const nonIdKeys: Partial<Record<NativeOrdinaryTable, string>> = {
  workflow_workbook_selections: "workflow_id",
  worker_pools: "workflow",
  auth_leases: "credential_key",
};
function valueAt(record: unknown, path: string): string | number | null {
  let value: unknown = record;
  for (const part of path.split(".")) value = value !== null && typeof value === "object" ? Reflect.get(value,part) : undefined;
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return Number(value);
  return FieldValueSchema.parse(value);
}
export function isNativeOrdinaryTable(table: AuthorityTableName): table is NativeOrdinaryTable { return Object.hasOwn(fields,table); }
type NativeRow = z.output<typeof RowSchema>;
type CheckpointInspection = {
  records: Map<string, Readonly<{ row: NativeRow; record: RunCheckpointRecord }>>;
  remainingCharacters: number;
};
let activeCheckpointInspection: CheckpointInspection | undefined;

export function inspectNativeReadinessRows<Result>(inspect: () => Result, reuse: boolean): Result {
  const previous = activeCheckpointInspection;
  activeCheckpointInspection = reuse ? { records: new Map(), remainingCharacters: 8 * 1024 * 1024 } : undefined;
  try { return nativeAuditInspection.inspect(inspect, reuse); }
  finally { activeCheckpointInspection = previous; }
}

function readInspectedCheckpoint(row: NativeRow, key: string, scope: CheckpointInspection): RunCheckpointRecord {
  const previous = scope.records.get(key);
  const columns = Object.keys(row);
  if (previous !== undefined && columns.length === Object.keys(previous.row).length
    && columns.every(column => Object.hasOwn(previous.row, column) && Object.is(previous.row[column], row[column]))) {
    return previous.record;
  }
  const record = decodeNativeCheckpoint(row);
  const characters = Object.values(row).reduce<number>((count, value) => count + (typeof value === "string" ? value.length : 0), 0);
  if (previous === undefined && scope.records.size < 4096 && characters <= scope.remainingCharacters) {
    deepFreeze(record);
    scope.records.set(key, { row, record });
    scope.remainingCharacters -= characters;
  }
  return record;
}

export function nativeOrdinaryRecordFromRow(table: "run_checkpoints", input: unknown, schemaVersion?: number): RunCheckpointRecord;
export function nativeOrdinaryRecordFromRow(table: NativeOrdinaryTable, input: unknown, schemaVersion?: number): unknown;
export function nativeOrdinaryRecordFromRow(table: NativeOrdinaryTable, input: unknown, schemaVersion = CURRENT_AUTHORITY_SCHEMA_VERSION): unknown {
  const row = RowSchema.parse(input);
  if (table === "run_checkpoints" && typeof row.id === "string" && activeCheckpointInspection !== undefined) {
    return readInspectedCheckpoint(row, row.id, activeCheckpointInspection);
  }
  return readNativeRecord(row, () => table === "run_checkpoints" ? decodeNativeCheckpoint(row) : decodeNativeOrdinaryRecord(table, row, schemaVersion),
    `${table}:${schemaVersion}:`, nonIdKeys[table]);
}

const nativeRecordIntegrityFailures = new WeakSet<Error>();

export function isNativeRecordIntegrityFailure(error: Error): boolean {
  return nativeRecordIntegrityFailures.has(error);
}

function nativeRecordIntegrityError(message: string): Error {
  const error = new Error(message);
  nativeRecordIntegrityFailures.add(error);
  return error;
}

function decodePrivateRecord<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  let failure: "invalid-record" | "unexpected-error";
  try {
    const payload: unknown = JSON.parse(z.string().parse(input));
    return schema.parse(payload);
  } catch (error) {
    failure = error instanceof z.ZodError || error instanceof SyntaxError ? "invalid-record" : "unexpected-error";
  }
  throw failure === "invalid-record" ? nativeRecordIntegrityError(message) : new Error(message);
}

function assertMappedColumns(table: NativeOrdinaryTable, row: NativeRow, record: unknown): void {
  for (const [column,path] of Object.entries(fields[table])) {
    if (row[column] !== valueAt(record,path)) throw nativeRecordIntegrityError(`${table}-row-${column}-mismatch`);
  }
}

function assertExtraColumns(table: NativeOrdinaryTable, row: NativeRow, extras: Readonly<Record<string, string | number | null>>): void {
  for (const [key,value] of Object.entries(extras)) if (row[key] !== value) throw nativeRecordIntegrityError(`${table}-row-${key}-mismatch`);
  const expectedKeys = [...Object.keys(fields[table]), ...Object.keys(extras), "payload_json"];
  if (Object.keys(row).length !== expectedKeys.length || !expectedKeys.every(key => Object.hasOwn(row, key))) throw nativeRecordIntegrityError(`${table}-row-columns-mismatch`);
}

export class CheckpointDigestMismatch extends Error {
  readonly owner: Pick<RunCheckpointRecord, "runId" | "workflowId" | "itemId" | "attempt" | "claimGeneration" | "nodeId" | "writtenAt">;

  constructor({ runId, workflowId, itemId, attempt, claimGeneration, nodeId, writtenAt }: RunCheckpointRecord) {
    super("run_checkpoints-row-output_digest-mismatch");
    this.name = "CheckpointDigestMismatch";
    this.owner = { runId, workflowId, itemId, attempt, claimGeneration, nodeId, writtenAt };
    nativeRecordIntegrityFailures.add(this);
  }
}

function decodeNativeCheckpoint(row: NativeRow): RunCheckpointRecord {
  const record = RunCheckpointRecordSchema.parse(JSON.parse(z.string().parse(row.payload_json)));
  assertMappedColumns("run_checkpoints", row, record);
  const digest = FingerprintSchema.parse(row.output_digest);
  assertExtraColumns("run_checkpoints", row, { id: checkpointRecordKey(record), output_digest: digest });
  if (digest !== deriveCheckpointOutputDigest(record.output)) {
    if (record.output.reusedWrite !== undefined || record.operationSources?.length) throw nativeRecordIntegrityError("run_checkpoints-write-linked-output_digest-mismatch");
    throw new CheckpointDigestMismatch(record);
  }
  return record;
}

function decodeNativeOrdinaryRecord(table: Exclude<NativeOrdinaryTable, "run_checkpoints">, row: NativeRow, schemaVersion: number): unknown {
  const schema = table === "notification_states" ? notificationHealthSchemaForVersion(schemaVersion) : AUTHORITY_RECORD_SCHEMA_REGISTRY[table];
  const record: unknown = table === "run_results"
    ? decodePrivateRecord(AUTHORITY_RECORD_SCHEMA_REGISTRY[table], row.payload_json, "run-result-payload-invalid")
    : table === "command_audits" ? nativeAuditInspection.readPayload(z.string().parse(row.payload_json))
      : schema.parse(JSON.parse(z.string().parse(row.payload_json)));
  assertMappedColumns(table, row, record);
  const object = ValueObjectSchema.parse(record);
  const extras: Record<string,string | number | null> = {};
  if (schemaVersion >= 20 && table === "run_results") {
    const terminal = runSettlementContext(row, schemaVersion);
    if (terminal.lifecycle.state !== "terminal"
      || ([["runId","runId"],["workflow","workflowId"],["attempt","attempt"],["descriptorVersion","descriptorVersion"],
        ["contractFingerprint","contractFingerprint"],["configSnapshotId","configSnapshotId"],["configFingerprint","configFingerprint"]] as const).some(
        ([field,key]) => Reflect.get(terminal.envelope,field) !== object[key])) throw nativeRecordIntegrityError("run-settlement-result-mismatch");
    if (terminal.completion === undefined) {
      const evidence = z.object({ value: z.object({ kind: z.literal("lifecycle-evidence"), appliedVersion: z.number().int().positive() }) }).parse(object.result).value;
      if (evidence.appliedVersion !== terminal.version) throw nativeRecordIntegrityError("run-settlement-context-mismatch");
    }
    extras.id = `${String(object.runId)}:${terminal.version}`;
    extras.settlement_version = terminal.version;
    extras.terminal_run_json = z.string().parse(row.terminal_run_json);
  } else if (schemaVersion >= 20 && table === "run_receipts") {
    extras.settlement_version = z.number().int().positive().parse(row.settlement_version);
  } else if (schemaVersion >= LIST_INDEX_SCHEMA_VERSION && table === "delegation_dependencies") extras.parent_run_id = z.string().parse(object.parentRunId);
  else if (table === "gate_results") extras.id = `${String(object.runId)}:${String(object.gateId)}`;
  else if (table === "diagnostic_files") {
    const attachment = ValueObjectSchema.parse(object.attachment);
    extras.id = `${String(object.bundleId)}:${String(attachment.artifactId)}`;
  } else if (table === "run_failures") {
    const resolution = decodePrivateRecord(FailureResolutionSchema, row.resolution_json, "failure-resolution-annotation-invalid");
    extras.resolution_json = z.string().parse(row.resolution_json); extras.resolution_version = resolution.version;
  } else if (table === "write_intents") {
    confirmationPublicationFromRow(WriteIntentRecordSchema.parse(record),row.publication_json);
    extras.publication_json = row.publication_json ?? null;
  } else if (table === "notifications") {
    extras.publications_json = z.string().parse(row.publications_json);
    validateNotificationPublicationArray(record, JSON.parse(extras.publications_json), schemaVersion);
    extras.run_id = NotificationRecordSchema.parse(record).links.find(link => "runId" in link)?.runId ?? null;
  }
  assertExtraColumns(table, row, extras);
  return record;
}

type DamageOwner = CheckpointDigestMismatch["owner"];
export type CheckpointDamage = {
  owner: DamageOwner;
  rows: Map<string, DamageOwner>;
  recorded: Set<string>;
};
const proving = new WeakMap<object, CheckpointDamage>();
const admitted = new WeakMap<object, CheckpointDamage>();

export function admittedDamage(database: object) {
  return admitted.get(database);
}

export function proveCheckpointDamage<T>(database: object, owner: DamageOwner, verify: (damage: CheckpointDamage) => T): T {
  const damage: CheckpointDamage = { owner, rows: new Map(), recorded: new Set() };
  proving.set(database, damage);
  try {
    const result = verify(damage);
    if (!damage.rows.size || damage.rows.size !== damage.recorded.size || [...damage.rows.keys()].some(key => !damage.recorded.has(key)))
      throw new Error("checkpoint-damage-recording-unproved");
    admitted.set(database, damage);
    return result;
  } finally { proving.delete(database); }
}

function matchesOwner(damage: CheckpointDamage, owner: DamageOwner) {
  return damage.owner.runId === owner.runId && damage.owner.workflowId === owner.workflowId && damage.owner.itemId === owner.itemId;
}

export function inspectOrdinaryRow(database: object, table: NativeOrdinaryTable, row: unknown, version: number): unknown {
  try { return nativeOrdinaryRecordFromRow(table, row, version); }
  catch (error) {
    const damage = proving.get(database);
    if (table !== "run_checkpoints" || !(error instanceof CheckpointDigestMismatch) || !damage || !matchesOwner(damage, error.owner)) throw error;
    damage.rows.set(canonicalJsonStringify(error.owner), error.owner);
    return { kind: "unreadable-checkpoint", owner: error.owner };
  }
}

type CheckpointReference = DamageOwner & { outputDigest: string };

export function storedCheckpointReference(
  database: object, reference: CheckpointReference, recordedOwner: string | undefined, read: () => CheckpointReference | undefined,
) {
  try { return read(); }
  catch (error) {
    const proof = proving.get(database), damage = proof ?? admitted.get(database);
    if (!(error instanceof CheckpointDigestMismatch) || !damage || recordedOwner !== error.owner.runId || !matchesOwner(damage, error.owner)) throw error;
    const key = canonicalJsonStringify(error.owner);
    if (!proof && !damage.rows.has(key)) throw error;
    proof?.recorded.add(key);
    return { ...error.owner, outputDigest: reference.outputDigest };
  }
}

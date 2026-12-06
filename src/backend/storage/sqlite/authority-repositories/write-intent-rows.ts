import type { RunRecordRefusal } from "../../../../models/config/authority.js";
import { confirmationPublicationFromRow, type ConfirmationPublication } from "../../../../models/events/confirmed-operation.js";
import { runClaim, type RunRecord } from "../../../../models/run/record.js";
import { repeatEvidenceDigest } from "../../../../models/run/rerun.js";
import { WorkerControlRefusal } from "../../../../models/run/worker-control.js";
import type { RunClaimToken } from "../../../../models/run/worker.js";
import { BrowserSystemIdSchema, FingerprintSchema } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { WriteAttemptRecordSchema, WriteIntentRecordSchema, type WriteAttemptRecord, type WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import type { WriteEvent } from "../../../../rules/write-safety/write-transitions.js";
import { sqliteChanges } from "../authority-connection.js";
import { applyWriteTransition, PermanentWriteResolutionSchema, type PermanentWriteResolution } from "../write-commit-contracts.js";
import type { AuthorityConnection, AuthorityWriteReads, AuthorityWriteRows } from "./connection.js";

type WriteRowConnection = Pick<AuthorityConnection, "authorityWrite" | "parseNativeRow" | "prepare" | "readRecord" | "withAuthorityTransaction"> & Readonly<{
  /** Marks the open authority transaction as having changed rows outside `authorityWrite`. */
  markAuthorityDirty(): void;
  writeReads: Pick<AuthorityWriteReads, "assertCurrentExecution" | "authenticDescendantHome" | "readRun" | "workerSlot">;
}>;
type WriteExpectation = Readonly<{ generation?: number; version?: number }>;

/** The owner check's refusal, or the typed refusal a caller raised from it with that refusal as its cause. */
export function isWorkerExecutionLost(error: unknown): boolean {
  const lost = (value: unknown) => value instanceof WorkerControlRefusal && value.message === "worker-execution-lost";
  return lost(error) || error instanceof Error && !(error instanceof AggregateError) && lost(error.cause);
}

class WriteFenceLost extends WorkerControlRefusal {
  constructor(readonly resolution: PermanentWriteResolution) { super("worker-execution-lost"); }
}

function refuseFence(refusal: RunRecordRefusal): PermanentWriteResolution {
  const resolution = PermanentWriteResolutionSchema.parse({ state: "refused", refusal });
  if (refusal.reason === "lost") throw new WriteFenceLost(resolution);
  return resolution;
}

/** A lost owner's fence unwinds its own savepoint, never releasing it, then returns the refusal. */
function unwindLostFence(connection: WriteRowConnection, work: () => PermanentWriteResolution): PermanentWriteResolution {
  try { return connection.withAuthorityTransaction(work); }
  catch (error) { if (error instanceof WriteFenceLost) return error.resolution; throw error; }
}

function requireIntent(connection: WriteRowConnection, writeIntentId: string): WriteIntentRecord {
  const current = connection.readRecord("write_intents", writeIntentId, WriteIntentRecordSchema);
  if (current === undefined) throw new Error(`write intent ${writeIntentId} does not exist`);
  return current;
}

function requireAttempt(connection: WriteRowConnection, writeAttemptId: string): WriteAttemptRecord {
  const attempt = connection.readRecord("write_attempts", writeAttemptId, WriteAttemptRecordSchema);
  if (attempt === undefined) throw new Error(`write attempt ${writeAttemptId} does not exist`);
  return attempt;
}

function readWrite(connection: WriteRowConnection, writeIntentId: string, expected: WriteExpectation) {
  const current = requireIntent(connection, writeIntentId);
  if (expected.generation !== undefined && current.generation !== expected.generation) {
    throw new Error(`write intent ${writeIntentId} is at generation ${String(current.generation)}, not ${String(expected.generation)}; the transition is stale`);
  }
  if (expected.version !== undefined && current.version !== expected.version) {
    throw new Error(`write intent ${writeIntentId} is at version ${String(current.version)}, not ${String(expected.version)}; the transition is stale`);
  }
  return Object.freeze({ intent: current,
    attempt: current.status === "observed-present" ? undefined : requireAttempt(connection, current.currentAttemptId) });
}

function transitionWrite(connection: WriteRowConnection, writeIntentId: string, expected: WriteExpectation, event: WriteEvent) {
  const { intent, attempt } = readWrite(connection, writeIntentId, expected);
  return applyWriteTransition(intent, attempt, event);
}

/** Whether the claim no longer holds the run, or a descendant run's worker slot no longer proves its home. */
function claimLost(connection: WriteRowConnection, run: RunRecord | undefined, claim: RunClaimToken): boolean {
  const held = run === undefined ? undefined : runClaim(run);
  if (held === undefined || held.workerId !== claim.workerId || held.claimGeneration !== claim.claimGeneration) {
    return true;
  }
  const slot = connection.writeReads.workerSlot(claim.workerId);
  return run?.envelope.parent !== undefined && (slot === undefined || slot.retiredAt !== null
    || !connection.writeReads.authenticDescendantHome(run, slot.workflow));
}

function fenceRefusal(
  connection: WriteRowConnection,
  intent: Extract<WriteIntentRecord, { status: "attempting" }>,
  claim: RunClaimToken,
): RunRecordRefusal | undefined {
  const run = connection.writeReads.readRun(intent.runId);
  if (claimLost(connection, run, claim)) return { reason: "lost" };
  if (run?.lifecycle.state !== "running" || run.cancelRequested === true || run.pause?.state === "requested"
    || run.envelope.attempt !== intent.runAttempt) {
    return { reason: "invalid-state" };
  }
  try { connection.writeReads.assertCurrentExecution(intent.runId, claim); }
  catch (error) {
    if (isWorkerExecutionLost(error)) return { reason: "lost" };
    throw error;
  }
  return undefined;
}

function listByBusinessKey(connection: WriteRowConnection, system: unknown, digest: unknown): readonly WriteIntentRecord[] {
  const rows = connection.prepare(`
            SELECT * FROM write_intents WHERE system = ? AND
              (json_extract(payload_json, '$.idempotencyKeyDigest') = ? OR
               json_extract(payload_json, '$.occurrence.businessKeyDigest') = ?)
            ORDER BY id
          `).all(BrowserSystemIdSchema.parse(system), FingerprintSchema.parse(digest), FingerprintSchema.parse(digest));
  return Object.freeze(rows.map((row) => connection.parseNativeRow("write_intents",row,WriteIntentRecordSchema)));
}

function assertBusinessAdmission(connection: WriteRowConnection, intent: WriteIntentRecord): void {
  const businessDigest = intent.status !== "observed-present" && intent.occurrence !== undefined
    ? intent.occurrence.businessKeyDigest : intent.idempotencyKeyDigest;
  const unresolved = listByBusinessKey(connection, intent.system, businessDigest)
    .find((other) => other.idempotencyKey !== intent.idempotencyKey
      && (other.status !== "committed" && other.status !== "observed-present"));
  if (unresolved !== undefined) throw new Error("business key has an unresolved write occurrence");
  if (intent.status !== "observed-present" && intent.occurrence !== undefined) {
    const settled = listByBusinessKey(connection, intent.system, businessDigest)
      .filter((other) => other.idempotencyKey !== intent.idempotencyKey
        && (other.status === "committed" || other.status === "observed-present"));
    if (settled.length !== intent.occurrence.baselineEvidence.length || settled.some((other) =>
      !intent.occurrence?.baselineEvidence.some((proof) => proof.writeIntentId === other.writeIntentId
        && proof.evidenceDigest === repeatEvidenceDigest(other, intent.occurrence?.protectedBindings)))) {
      throw new Error("confirmation-required: repeat completion evidence changed before fence");
    }
  }
}

function findPermanent(connection: WriteRowConnection, system: string, idempotencyKey: string): WriteIntentRecord | undefined {
  const row = connection.prepare(`
      SELECT * FROM write_intents WHERE system = ? AND idempotency_key = ?
    `).get(system, idempotencyKey);
  if (row === undefined) return undefined;
  return connection.parseNativeRow("write_intents",row,WriteIntentRecordSchema);
}

function insertIntent(connection: WriteRowConnection, record: WriteIntentRecord): void {
  if(record.status === "committed") throw new Error("confirmed-write-publication-required");
  const json = canonicalJsonStringify(record);
  connection.authorityWrite("write_intents", () => {
    const existingById = connection.readRecord("write_intents", record.writeIntentId, WriteIntentRecordSchema);
    if (existingById !== undefined) throw new Error(`write intent id ${record.writeIntentId} already exists with a different permanent key`);
    const digestCollision = connection.prepare(`
        SELECT system, idempotency_key FROM write_intents WHERE idempotency_key_digest = ?
      `).get(record.idempotencyKeyDigest);
    if (digestCollision !== undefined) {
      throw new Error("write intent digest is already bound to a different permanent key");
    }
    const result = connection.prepare(`
        INSERT INTO write_intents (
          id, system, idempotency_key, idempotency_key_digest, status, generation, run_id, payload_json, publication_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
      `).run(
      record.writeIntentId, record.system, record.idempotencyKey, record.idempotencyKeyDigest, record.status, record.generation,
      "runId" in record ? record.runId : null, json, record.createdAt, record.updatedAt,
    );
    return { result: undefined, changes: sqliteChanges(result.changes) };
  });
}

function insertAttempt(connection: WriteRowConnection, record: WriteAttemptRecord): void {
  const json = canonicalJsonStringify(record);
  connection.authorityWrite("write_attempts", () => {
    const result = connection.prepare(`
        INSERT INTO write_attempts (
          id, intent_id, generation, run_id, payload_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(record.writeAttemptId, record.writeIntentId, record.generation, record.runId, json, record.recordedAt);
    return { result: undefined, changes: sqliteChanges(result.changes) };
  });
}

function replaceIntent(connection: WriteRowConnection, record: WriteIntentRecord, publication?: ConfirmationPublication): void {
  const publicationJson = publication === undefined ? null : canonicalJsonStringify(publication);
  confirmationPublicationFromRow(record,publicationJson);
  const result = connection.prepare(`
      UPDATE write_intents
      SET status = ?, generation = ?, run_id = ?, payload_json = ?, updated_at = ?, publication_json = ?
      WHERE id = ? AND idempotency_key_digest = ? AND json_extract(payload_json,'$.version') = ?
    `).run(record.status, record.generation, "runId" in record ? record.runId : null, canonicalJsonStringify(record), record.updatedAt, publicationJson, record.writeIntentId, record.idempotencyKeyDigest, record.version - 1);
  const changes = sqliteChanges(result.changes);
  if (changes !== 1) throw new Error(`write intent ${record.writeIntentId} atomic state update affected ${String(changes)} rows`);
  connection.markAuthorityDirty();
}

function replaceAttempt(connection: WriteRowConnection, record: WriteAttemptRecord): void {
  const result = connection.prepare(`
      UPDATE write_attempts SET payload_json = ?, created_at = ?
      WHERE id = ? AND intent_id = ? AND generation = ? AND json_extract(payload_json,'$.outcome.state')='attempting'
    `).run(canonicalJsonStringify(record), record.recordedAt, record.writeAttemptId, record.writeIntentId, record.generation);
  const changes = sqliteChanges(result.changes);
  if (changes !== 1) throw new Error(`write attempt ${record.writeAttemptId} atomic state update affected ${String(changes)} rows`);
  connection.markAuthorityDirty();
}

/** Write intent and attempt row I/O with the fence checks, over the coordinator's connection. */
export function createWriteIntentRows(connection: WriteRowConnection): AuthorityWriteRows {
  // Typed before freezing so each arrow takes its parameter types from the contract.
  const rows: AuthorityWriteRows = {
    requireAttempt: (writeAttemptId) => requireAttempt(connection, writeAttemptId),
    readWrite: (writeIntentId, expected) => readWrite(connection, writeIntentId, expected),
    transitionWrite: (writeIntentId, expected, event) => transitionWrite(connection, writeIntentId, expected, event),
    fenceRefusal: (intent, claim) => fenceRefusal(connection, intent, claim),
    refuseFence,
    unwindLostFence: (work) => unwindLostFence(connection, work),
    assertBusinessAdmission: (intent) => { assertBusinessAdmission(connection, intent); },
    findPermanent: (system, idempotencyKey) => findPermanent(connection, system, idempotencyKey),
    listByBusinessKey: (system, digest) => listByBusinessKey(connection, system, digest),
    insertIntent: (record) => { insertIntent(connection, record); },
    insertAttempt: (record) => { insertAttempt(connection, record); },
    replaceIntent: (record, publication) => { replaceIntent(connection, record, publication); },
    replaceAttempt: (record) => { replaceAttempt(connection, record); },
  };
  return Object.freeze(rows);
}

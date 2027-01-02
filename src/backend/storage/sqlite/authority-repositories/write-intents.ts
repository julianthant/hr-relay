import { z } from "zod";
import { DryRunWriteSafetyCountsSchema } from "../../../../models/trust/dry-run-scenario.js";
import { BrowserSystemIdSchema, ItemIdSchema, RunIdSchema, TaskIdSchema, WorkflowIdSchema, WriteIntentIdSchema } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { authenticateParkedWriteRecheck } from "../../../../rules/write-safety/parked-resolution.js";
import { IdempotencyKeySchema, WriteAttemptRecordSchema, WriteIntentRecordSchema, type WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import { RuntimeLifetimeLock } from "../../admission/lifetime-lock.js";
import { readListedWrite } from "../subject-writes.js";
import { CountRowSchema } from "../authority-connection.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import { applyWriteTransition, PermanentWriteResolutionSchema, WriteFenceInputSchema, WriteIntentParkRequestSchema,
  WriteIntentRetrySettlementRequestSchema, WriteRecheckParkRequestSchema, WriteRecheckRequestSchema, WriteRefenceInputSchema,
} from "../write-commit-contracts.js";
import type { AuthorityConnection, AuthorityNativeOperations, AuthorityWriteReads, AuthorityWriteRows } from "./connection.js";

type WriteIntentConnection = Pick<AuthorityConnection, "parseNativeRow" | "prepare" | "readRecord" | "withAuthorityTransaction"> & Readonly<{
  writeRows: Omit<AuthorityWriteRows, "requireAttempt">;
  nativeOperations: Pick<AuthorityNativeOperations, "assertConfirmationPublication" | "authenticatedPublicationDeletion" | "readConfirmationPublication">;
  writeReads: Pick<AuthorityWriteReads, "getCommand" | "getCommandAudit" | "readRun">;
}>;
type WriteRepositories = Pick<AuthorityRepositories, "writeAttempts" | "writeIntents">;
type AttemptingIntent = Extract<WriteIntentRecord, { status: "attempting" }>;

function recordObservedPresent(connection: WriteIntentConnection, input: unknown) {
  const record = WriteIntentRecordSchema.parse(input);
  if (record.status !== "observed-present") {
    throw new Error(`recordObservedPresent requires observed-present status, received ${record.status}`);
  }
  return connection.withAuthorityTransaction(() => {
    connection.writeRows.assertBusinessAdmission(record);
    const existing = connection.writeRows.findPermanent(record.system, record.idempotencyKey);
    if (existing !== undefined) {
      return PermanentWriteResolutionSchema.parse({ state: "existing", intent: existing });
    }
    connection.writeRows.insertIntent(record);
    return PermanentWriteResolutionSchema.parse({ state: "recorded-observed-present", intent: record });
  });
}

function fenceAttempt(connection: WriteIntentConnection, input: unknown) {
  const { intent, attempt, claim } = WriteFenceInputSchema.parse(input);
  if (intent.status !== "attempting") throw new Error("write fence requires an attempting intent");
  return connection.writeRows.unwindLostFence(() => {
    connection.writeRows.assertBusinessAdmission(intent);
    const refusal = connection.writeRows.fenceRefusal(intent, claim);
    if (refusal !== undefined) return connection.writeRows.refuseFence(refusal);
    const existing = connection.writeRows.findPermanent(intent.system, intent.idempotencyKey);
    if (existing !== undefined) {
      return PermanentWriteResolutionSchema.parse({ state: "existing", intent: existing });
    }
    connection.writeRows.insertIntent(intent);
    connection.writeRows.insertAttempt(attempt);
    return PermanentWriteResolutionSchema.parse({ state: "fenced", intent, attempt });
  });
}

function assertRefenceAdvance(current: ReturnType<typeof applyWriteTransition>["intent"], intent: AttemptingIntent): void {
  if (intent.generation !== current.generation + 1) {
    throw new Error(`re-fence of ${intent.writeIntentId} must advance generation ${String(current.generation)} by exactly one, not to ${String(intent.generation)}`);
  }
  for (const [field, currentValue, nextValue] of [
    ["system", current.system, intent.system],
    ["idempotencyKey", current.idempotencyKey, intent.idempotencyKey],
    ["idempotencyKeyDigest", current.idempotencyKeyDigest, intent.idempotencyKeyDigest],
    ["workflowId", current.workflowId, intent.workflowId],
    ["itemId", current.itemId, intent.itemId],
    ["taskId", current.taskId, intent.taskId],
    ["createdAt", current.createdAt, intent.createdAt],
  ] as const) {
    if (currentValue !== nextValue) {
      throw new Error(`re-fence of ${intent.writeIntentId} may not change permanent ${field}`);
    }
  }
  if (intent.version !== current.version + 1) {
    throw new Error(`re-fence of ${intent.writeIntentId} must advance version ${String(current.version)} by exactly one`);
  }
  if (canonicalJsonStringify(intent.bindingProof) === canonicalJsonStringify(current.bindingProof)) {
    throw new Error(`re-fence of ${intent.writeIntentId} must carry a FRESH binding proof; reusing generation ${String(current.generation)}'s proof is refused`);
  }
}

function refenceRetryable(connection: WriteIntentConnection, input: unknown) {
  const { expectedVersion, intent, attempt, claim } = WriteRefenceInputSchema.parse(input);
  if (intent.status !== "attempting") {
    throw new Error(`re-fence of ${intent.writeIntentId} must present an attempting intent, not ${intent.status}`);
  }
  return connection.writeRows.unwindLostFence(() => {
    const refusal = connection.writeRows.fenceRefusal(intent, claim);
    if (refusal !== undefined) return connection.writeRows.refuseFence(refusal);
    const stored = connection.writeRows.readWrite(intent.writeIntentId, {});
    if (canonicalJsonStringify(stored.intent.status === "observed-present" ? null : stored.intent.occurrence ?? null)
      !== canonicalJsonStringify(intent.occurrence ?? null)) {
      throw new Error("re-fence may not change permanent occurrence authorization");
    }
    connection.writeRows.assertBusinessAdmission(intent);
    const next = applyWriteTransition(stored.intent, stored.attempt, { type: "refence" });
    const current = next.intent;
    if (current.version !== expectedVersion) {
      throw new Error(`write intent ${intent.writeIntentId} is at version ${String(current.version)}, not ${String(expectedVersion)}; the re-fence is stale`);
    }
    if (intent.status !== next.status || attempt.outcome.state !== next.outcome) {
      throw new Error(`re-fence of ${intent.writeIntentId} must present a ${next.status}/${next.outcome} write`);
    }
    assertRefenceAdvance(current, intent);
    connection.writeRows.replaceIntent(intent);
    connection.writeRows.insertAttempt(attempt);
    return PermanentWriteResolutionSchema.parse({ state: "fenced", intent, attempt });
  });
}

function requestRecheck(connection: WriteIntentConnection, input: unknown) {
  const request = WriteRecheckRequestSchema.parse(input);
  return connection.withAuthorityTransaction(() => {
    const { intent: current, attempt } = connection.writeRows.readWrite(request.writeIntentId, { generation: request.generation, version: request.expectedVersion });
    if (current.status !== "parked" || current.recheck !== undefined) throw new Error("parked-write-recheck-parked-intent-required");
    const run = connection.writeReads.readRun(current.runId);
    if (run?.lifecycle.state !== "parked-write" || run.version !== request.recheck.expectedRunVersion
      || run.lifecycle.writeIntentId !== current.writeIntentId || run.lifecycle.intentGeneration !== current.generation) throw new Error("parked-write-recheck-run-mismatch");
    const intent = WriteIntentRecordSchema.parse({ ...current, recheck: request.recheck,
      version: current.version + 1, updatedAt: request.recheck.requestedAt });
    authenticateParkedWriteRecheck(intent, attempt,
      connection.writeReads.getCommand(request.recheck.commandId), connection.writeReads.getCommandAudit(request.recheck.auditId));
    connection.writeRows.replaceIntent(intent);
    return intent;
  });
}

function parkRecheck(connection: WriteIntentConnection, input: unknown) {
  const request = WriteRecheckParkRequestSchema.parse(input);
  return connection.withAuthorityTransaction(() => {
    const { intent: current } = connection.writeRows.readWrite(request.writeIntentId, { generation: request.generation, version: request.expectedVersion });
    if (current.status !== "parked" || current.recheck?.commandId !== request.commandId) throw new Error("parked-write-recheck-request-mismatch");
    const { recheck: _recheck, ...base } = current;
    const intent = WriteIntentRecordSchema.parse({ ...base, parkedCode: request.code, message: request.message,
      authorityReason: request.authorityReason, version: current.version + 1, updatedAt: request.now });
    connection.writeRows.replaceIntent(intent);
    return intent;
  });
}

function withdrawAbsence(connection: WriteIntentConnection, input: unknown, lock: RuntimeLifetimeLock) {
  if (!(lock instanceof RuntimeLifetimeLock)) throw new Error("crash-recovery-lock-required");
  lock.assertHeld();
  const request = WriteIntentParkRequestSchema.parse(input);
  return connection.withAuthorityTransaction(() => {
    const next = connection.writeRows.transitionWrite(request.writeIntentId, { generation: request.generation, version: request.expectedVersion },
      { type: "withdraw-absence" });
    if (next.intent.status !== "retryable") throw new Error("write-absence-withdrawal-retryable-intent-required");
    const { settlement: _settlement, resolvedAt: _resolvedAt, resolution: _resolution, ...base } = next.intent;
    const intent = WriteIntentRecordSchema.parse({ ...base, status: next.status, parkedCode: request.code, message: request.message,
      authorityReason: request.authorityReason, version: base.version + 1, updatedAt: request.now });
    connection.writeRows.replaceIntent(intent);
    return intent;
  });
}

function parkAttempt(connection: WriteIntentConnection, input: unknown) {
  const request = WriteIntentParkRequestSchema.parse(input);
  return connection.withAuthorityTransaction(() => {
    const next = connection.writeRows.transitionWrite(request.writeIntentId, { generation: request.generation, version: request.expectedVersion },
      { type: "park", code: request.code });
    const { intent: current, attempt: currentAttempt } = next;
    const parked = WriteIntentRecordSchema.parse({
      ...current, status: next.status, parkedCode: request.code, message: request.message,
      authorityReason: request.authorityReason, version: current.version + 1, updatedAt: request.now,
    });
    const parkedAttempt = WriteAttemptRecordSchema.parse({
      ...currentAttempt,
      outcome: { state: next.outcome, code: request.code, message: request.message, authorityReason: request.authorityReason },
      recordedAt: request.now,
    });
    connection.writeRows.replaceIntent(parked);
    connection.writeRows.replaceAttempt(parkedAttempt);
    return parked;
  });
}

function settleRetryable(connection: WriteIntentConnection, input: unknown) {
  const request = WriteIntentRetrySettlementRequestSchema.parse(input);
  return connection.withAuthorityTransaction(() => {
    const next = connection.writeRows.transitionWrite(request.writeIntentId, { generation: request.generation, version: request.expectedVersion },
      { type: "settle-safe-to-retry" });
    const { intent: current, attempt: currentAttempt } = next;
    const { parkedCode: _parkedCode, message: _message, authorityReason: _authorityReason, ...base } = {
      parkedCode: undefined, message: undefined, authorityReason: undefined, ...current,
    };
    const retryable = WriteIntentRecordSchema.parse({
      ...base, status: next.status, settlement: request.settlement, resolvedAt: request.now,
      version: current.version + 1, updatedAt: request.now,
    });
    const settledAttempt = WriteAttemptRecordSchema.parse({
      ...currentAttempt,
      outcome: { state: next.outcome, settlement: request.settlement },
      recordedAt: request.now,
    });
    connection.writeRows.replaceIntent(retryable);
    connection.writeRows.replaceAttempt(settledAttempt);
    return retryable;
  });
}

function listAttemptingByItem(connection: WriteIntentConnection, input: unknown) {
  const request = z.strictObject({ workflowId: WorkflowIdSchema, itemId: ItemIdSchema }).parse(input);
  const rows = connection.prepare(`
            SELECT * FROM write_intents
            WHERE status = 'attempting'
              AND json_extract(payload_json, '$.workflowId') = ?
              AND json_extract(payload_json, '$.itemId') = ?
            ORDER BY id
          `).all(request.workflowId, request.itemId);
  return Object.freeze(rows.map((row) => {
    const intent = connection.parseNativeRow("write_intents",row,WriteIntentRecordSchema);
    if (intent.status !== "attempting") throw new Error("attempting intent index disagrees with its record");
    return intent;
  }));
}

function listWriteIntents(connection: WriteIntentConnection, where: string, values: readonly string[], options?: { protectRead: boolean; useStatusIndex?: boolean }) {
  const index = options?.useStatusIndex ? " INDEXED BY write_intents_status_idx" : "";
  const rows = connection.prepare(`SELECT * FROM write_intents${index} WHERE ${where} ORDER BY created_at, id`).all(...values);
  return Object.freeze(rows.map(row => readListedWrite(row, options?.protectRead === true, () => connection.parseNativeRow("write_intents", row, WriteIntentRecordSchema))));
}

function listUnresolved(connection: WriteIntentConnection) {
  return listWriteIntents(connection, "status IN ('attempting', ?)", ["parked"], { protectRead: true }).map(intent => {
    if (intent.status !== "attempting" && intent.status !== "parked") throw new Error("unresolved intent index disagrees with its record");
    return intent;
  });
}

function countDryRunEvidenceByRun(connection: WriteIntentConnection, runId: string) {
  const parsedRunId = RunIdSchema.parse(runId);
  const count = (sql: string): number => CountRowSchema.parse(connection.prepare(sql).get(parsedRunId)).count;
  return DryRunWriteSafetyCountsSchema.parse({
    writeIntents: count(`
              SELECT count(*) AS count FROM write_intents
              WHERE json_extract(payload_json, '$.runId') = ?
            `),
    writeAttempts: count(`
              SELECT count(*) AS count FROM write_attempts AS attempt
              JOIN write_intents AS intent ON intent.id = attempt.intent_id
              WHERE json_extract(intent.payload_json, '$.runId') = ?
            `),
    confirmedOperations: count(`
              SELECT count(*) AS count FROM run_evidence
              WHERE run_id = ? AND json_extract(payload_json, '$.payload.kind') = 'operation-confirmed'
            `),
  });
}

function listAttemptsByIntent(connection: WriteIntentConnection, writeIntentId: string, scope: "all" | "latest") {
  const order = scope === "latest" ? "DESC LIMIT 1" : "ASC";
  const rows = connection.prepare(`SELECT * FROM write_attempts WHERE intent_id = ? ORDER BY generation ${order}`).all(WriteIntentIdSchema.parse(writeIntentId));
  return Object.freeze(rows.map((row) => connection.parseNativeRow("write_attempts", row, WriteAttemptRecordSchema)));
}

function createWriteIntentRepository(connection: WriteIntentConnection): WriteRepositories["writeIntents"] {
  return Object.freeze({
    getPublication: (id: string) => { connection.nativeOperations.assertConfirmationPublication(id); return connection.nativeOperations.readConfirmationPublication(id); },
    authenticatedDeletion: connection.nativeOperations.authenticatedPublicationDeletion,
    listByBusinessKey: (system: unknown, digest: unknown) => connection.writeRows.listByBusinessKey(system, digest),
    recordObservedPresent: (input: unknown) => recordObservedPresent(connection, input),
    fenceAttempt: (input: unknown) => fenceAttempt(connection, input),
    refenceRetryable: (input: unknown) => refenceRetryable(connection, input),
    requestRecheck: (input: unknown) => requestRecheck(connection, input),
    parkRecheck: (input: unknown) => parkRecheck(connection, input),
    withdrawAbsence: (input: unknown, lock: RuntimeLifetimeLock) => withdrawAbsence(connection, input, lock),
    parkAttempt: (input: unknown) => parkAttempt(connection, input),
    settleRetryable: (input: unknown) => settleRetryable(connection, input),
    get: (writeIntentId: string) => connection.readRecord("write_intents", writeIntentId, WriteIntentRecordSchema),
    findByPermanentKey: (system: unknown, idempotencyKey: unknown) => connection.writeRows.findPermanent(
      BrowserSystemIdSchema.parse(system),
      IdempotencyKeySchema.parse(idempotencyKey),
    ),
    listAttemptingByItem: (input: unknown) => listAttemptingByItem(connection, input),
    listBySystem: (system: string, settlement: "settled" | "unresolved" | "recorded", taskId?: string) => listWriteIntents(connection, {
      settled: "system = ? AND status IN ('committed', 'observed-present')", unresolved: "system = ? AND status IN ('attempting', 'parked')",
      recorded: "system = ?",
    }[settlement] + (taskId === undefined ? "" : " AND json_extract(payload_json, '$.taskId') = ?"),
    [BrowserSystemIdSchema.parse(system), ...(taskId === undefined ? [] : [TaskIdSchema.parse(taskId)])],
    { protectRead: settlement !== "settled", useStatusIndex: settlement === "unresolved" && taskId !== undefined }),
    listByRun: (runId: string) => listWriteIntents(connection, "json_extract(payload_json, '$.runId') = ?", [RunIdSchema.parse(runId)]),
    listOwned: (runId: string) => listWriteIntents(connection, "run_id = ?", [RunIdSchema.parse(runId)]),
    listOpenByRun: (runId: string) => listWriteIntents(connection, "(run_id = ? AND status IN ('attempting', 'parked', 'retryable')) OR "
      + "(json_extract(payload_json, '$.runId') = ? AND run_id IS NOT ?)", [RunIdSchema.parse(runId), runId, runId], { protectRead: true }),
    listForShutdown: () => listWriteIntents(connection, "status IN ('attempting', 'parked', 'retryable')", [], { protectRead: true }),
    listUnresolved: () => listUnresolved(connection),
    countDryRunEvidenceByRun: (runId: string) => countDryRunEvidenceByRun(connection, runId),
  });
}
export function createWriteRepositories(connection: WriteIntentConnection): WriteRepositories {
  return {
    writeIntents: createWriteIntentRepository(connection),
    writeAttempts: Object.freeze({
      get: (writeAttemptId: string) => connection.readRecord("write_attempts", writeAttemptId, WriteAttemptRecordSchema),
      latestForIntent: (id: string) => listAttemptsByIntent(connection, id, "latest")[0],
      listByIntent: (id: string) => listAttemptsByIntent(connection, id, "all"),
    }),
  };
}

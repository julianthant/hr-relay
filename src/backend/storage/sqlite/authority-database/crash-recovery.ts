import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { ERROR_CATALOG } from "../../../../models/failures/error-catalog.js";
import { completionFromAuthorization } from "../../../../models/run/completion.js";
import { RunRecordSchema, runClaim, runTransitionViolation, type RunRecord } from "../../../../models/run/record.js";
import { createRunTerminalEvidenceResult, deriveTerminalFailureDigest, type RunResultRecord } from "../../../../models/run/result.js";
import { FailureTerminalAuthorizationRecordSchema, type TerminalAuthorizationRecord } from "../../../../models/run/terminal-authorization.js";
import { CanonicalCrashRecoveryRequestSchema } from "../../../../models/run/worker.js";
import { FailureRecordSchema, settledWriteState, type FailureRecord } from "../../../../models/trust/failure.js";
import { RunIdSchema, WorkerIdSchema } from "../../../../rules/identity/ids.js";
import { lifecycleCommandId } from "../../../../rules/identity/identifiers.js";
import { DuoCeremonyLeaseRecordSchema, type DuoCeremonyLeaseRecord } from "../../../../rules/sessions/duo-ceremony-lease.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import { deriveWriteAuthorityReason } from "../../../../rules/write-safety/write-authority-reason.js";
import { RuntimeLifetimeLock } from "../../admission/lifetime-lock.js";
import { RunLifecycleCommandAuditRecordSchema } from "../../../../rules/commands/commands.js";
import { commandFromRow } from "../command-record-row.js";
import { RunContinuationRefusedError } from "../run-continuation.js";
import { WriteFenceRecordsSchema } from "../write-commit-contracts.js";
import { CanonicalWorkerTransitionRequestSchema } from "../run-store-contracts.js";
import type { AuthorityRepositories, AuthorityTerminalizationHooks } from "../authority-repositories.js";

type RecoveryRepository = {
  listIntents: AuthorityRepositories["writeIntents"]["listByRun"];
  parkAttempt: AuthorityRepositories["writeIntents"]["parkAttempt"];
  parkRecheck: AuthorityRepositories["writeIntents"]["parkRecheck"];
  withdrawAbsence: AuthorityRepositories["writeIntents"]["withdrawAbsence"];
  getWriteAttempt: AuthorityRepositories["writeAttempts"]["get"];
  authenticateRetry(run: RunRecord): void;
  writeRunIds(envelope: RunRecord["envelope"]): readonly string[];
  exclusiveLeases: Pick<AuthorityRepositories["exclusiveSessionLeases"], "held" | "heldByWorker" | "release">;
};

export type CrashRecoveryConnection = Readonly<{
  prepare: DatabaseSync["prepare"];
  readRun(runId: string): RunRecord | undefined;
  writeRun(run: RunRecord): void;
  authenticatePristineRetry(run: RunRecord): void;
  transaction<T>(work: (repositories: RecoveryRepository) => T): T;
  parseDuo(row: unknown): DuoCeremonyLeaseRecord;
  writeDuo(lease: DuoCeremonyLeaseRecord): void;
  assertAuthorizationMatchesRun(authorization: TerminalAuthorizationRecord, run: RunRecord): void;
  assertAuthorizationConsequence(authorization: TerminalAuthorizationRecord, run: RunRecord): void;
  insertFailure(record: FailureRecord): void;
  insertRunResult(record: RunResultRecord, terminal: RunRecord): void;
  afterFailureStorageStep: NonNullable<AuthorityTerminalizationHooks["afterFailureStorageStep"]>;
}>;

export function assertPristineQueuedRun(
  connection: Pick<CrashRecoveryConnection, "readRun" | "prepare" | "authenticatePristineRetry">, runId: string, expectedVersion: number,
): void {
  const run = connection.readRun(RunIdSchema.parse(runId));
  if (run === undefined || run.version !== expectedVersion || run.lifecycle.state !== "queued" || run.claimGeneration !== 0
    || connection.prepare("SELECT 1 FROM write_intents WHERE run_id=? LIMIT 1").get(runId) !== undefined
    || connection.prepare("SELECT 1 FROM run_checkpoints WHERE run_id=? LIMIT 1").get(runId) !== undefined) throw new Error("startup-stale-queue-custody-unproved");
  connection.authenticatePristineRetry(run);
}

function assertRecoveryLock(lock: RuntimeLifetimeLock): void {
  if (!(lock instanceof RuntimeLifetimeLock)) throw new Error("crash-recovery-lock-required");
  lock.assertHeld();
}

type LeaseReleaseConnection = Pick<CrashRecoveryConnection, "prepare" | "parseDuo" | "writeDuo" | "transaction">;

function releaseSessionLeases(connection: LeaseReleaseConnection, lock: RuntimeLifetimeLock, workerId: string | undefined, now: string) {
  assertRecoveryLock(lock);
  return connection.transaction(repositories => {
    const released: { kind: "duo" | "exclusive-session"; id: string; generation: number }[] = [];
    const duo = workerId === undefined ? connection.prepare("SELECT * FROM auth_leases WHERE state='held'").all()
      : connection.prepare("SELECT * FROM auth_leases WHERE holder_worker_id=? AND state='held'").all(workerId);
    for (const row of duo) {
      const current = connection.parseDuo(row);
      connection.writeDuo(DuoCeremonyLeaseRecordSchema.parse({ ...current, state: "released", releasedAt: now,
        version: current.version + 1, updatedAt: now }));
      released.push({ kind: "duo", id: current.credentialKey, generation: current.generation });
    }
    const leases = repositories.exclusiveLeases;
    for (const lease of workerId === undefined ? leases.held() : leases.heldByWorker(workerId)) {
      leases.release(lease, now);
      released.push({ kind: "exclusive-session", id: lease.identityKey, generation: lease.generation });
    }
    return released;
  });
}

export function settleInterruptedWorker(connection: LeaseReleaseConnection, lock: RuntimeLifetimeLock, workerId: string, now: string) {
  return releaseSessionLeases(connection, lock, WorkerIdSchema.parse(workerId), now);
}

export function releaseHeldSessionLeases(connection: LeaseReleaseConnection, lock: RuntimeLifetimeLock, now: string) {
  return releaseSessionLeases(connection, lock, undefined, now);
}

type RecoveryRequest = z.infer<typeof CanonicalCrashRecoveryRequestSchema>;

const crashMessage = (code: "RUN_CRASH_WRITE_UNRESOLVED" | "RUN_CRASH_BEFORE_SAVE") => `${code}: ${ERROR_CATALOG[code].text}`;

type OpenIntent = ReturnType<RecoveryRepository["listIntents"]>[number];

function openIntents(intents: readonly OpenIntent[]) {
  return intents.filter(intent => intent.status !== "committed" && intent.status !== "observed-present");
}

function onlyOpenIntent(intents: readonly OpenIntent[]): OpenIntent | undefined {
  const open = openIntents(intents);
  if (open.length > 1) throw new Error("crash-recovery-write-outcome-unproved");
  return open[0];
}

function withdrawUnusedAbsence(
  repositories: Pick<RecoveryRepository, "withdrawAbsence" | "getWriteAttempt">,
  intent: Extract<OpenIntent, { status: "retryable" }>, now: string, lock: RuntimeLifetimeLock,
): OpenIntent | undefined {
  if (repositories.getWriteAttempt(intent.currentAttemptId)?.outcome.state !== "parked") return undefined;
  return repositories.withdrawAbsence({ writeIntentId: intent.writeIntentId, generation: intent.generation,
    expectedVersion: intent.version, code: "unknown", message: crashMessage("RUN_CRASH_BEFORE_SAVE"), now,
    authorityReason: deriveWriteAuthorityReason("recovery-probe-unknown", "authority-row", "absence-unused-before-crash") }, lock);
}

type Attempting = Extract<OpenIntent, { status: "attempting" }>;

function fenceMismatch(port: Pick<RecoveryRepository, "getWriteAttempt">, intent: Attempting, run: RunRecord) {
  const { envelope } = run;
  if (intent.runId !== envelope.runId || intent.runAttempt !== envelope.attempt || intent.workflowId !== envelope.workflow
    || intent.itemId !== envelope.itemId) return "save-owner-mismatch";
  const attempt = port.getWriteAttempt(intent.currentAttemptId);
  return WriteFenceRecordsSchema.safeParse({ intent, attempt }).success ? undefined : "attempt-fence-unproved";
}

function parkLostAttempt(port: Pick<RecoveryRepository, "parkAttempt">, intent: Attempting, now: string) {
  port.parkAttempt({ writeIntentId: intent.writeIntentId, generation: intent.generation, expectedVersion: intent.version,
    code: "unknown", message: crashMessage("RUN_CRASH_WRITE_UNRESOLVED"), now,
    authorityReason: deriveWriteAuthorityReason("interrupted-write", "authority-row", "worker-exited-before-receipt") });
}

function appliedAudit(connection: CrashRecoveryConnection, commandId: string) {
  const rows = connection.prepare(`SELECT a.payload_json, c.outcome_json FROM command_audits a JOIN commands c ON c.id=a.command_id
    WHERE a.command_id=? AND a.id=json_extract(a.payload_json,'$.auditId') AND a.created_at=json_extract(a.payload_json,'$.completedAt')
    LIMIT 2`).all(commandId);
  const row = rows[0];
  if (rows.length !== 1 || typeof row?.payload_json !== "string" || row.payload_json !== row.outcome_json) return undefined;
  const audit = RunLifecycleCommandAuditRecordSchema.parse(JSON.parse(row.payload_json));
  return audit.result.kind === "run" && audit.result.terminal === undefined ? audit.result : undefined;
}

function crashRequest(connection: CrashRecoveryConnection, run: RunRecord) {
  const row = connection.prepare(`SELECT * FROM commands WHERE family='run-lifecycle' AND target_id=?
    AND json_extract(request_json,'$.operation')='recover-crash'
    AND json_extract(outcome_json,'$.result.kind')='run' AND json_type(outcome_json,'$.result.terminal') IS NULL
    AND json_extract(outcome_json,'$.result.appliedVersion')<=?
    ORDER BY json_extract(outcome_json,'$.result.appliedVersion') DESC LIMIT 1`).get(run.envelope.runId, run.version);
  if (row === undefined) return undefined;
  const command = commandFromRow(row);
  if (!("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== "recover-crash") return undefined;
  const request = CanonicalCrashRecoveryRequestSchema.parse(command.request);
  const applied = request.expectedVersion + 1;
  if (request.runId !== run.envelope.runId || applied > run.version || Number(request.claim.claimGeneration) !== Number(run.claimGeneration)
    || run.lifecycle.state !== "parked-write" || request.now !== run.lifecycle.parkedAt) return undefined;
  const result = appliedAudit(connection, command.commandId);
  if (result?.runId !== request.runId || result.appliedVersion !== applied) return undefined;
  if (applied === run.version) return request;
  return presentationOnly(connection, request, run.version) ? request : undefined;
}

function presentationOnly(connection: CrashRecoveryConnection, request: RecoveryRequest, version: number) {
  const applied = request.expectedVersion + 1;
  const later = connection.prepare(`SELECT count(*) AS total,
    count(DISTINCT CASE WHEN json_extract(request_json,'$.operation')='transition'
    AND json_type(request_json,'$.request.displayName') IS NOT NULL AND json_extract(outcome_json,'$.result.runId')=?
    AND json_extract(request_json,'$.request.expectedVersion')=json_extract(outcome_json,'$.result.appliedVersion')-1
    THEN json_extract(outcome_json,'$.result.appliedVersion') END) AS versions
    FROM commands WHERE family='run-lifecycle' AND target_id=? AND json_extract(outcome_json,'$.result.appliedVersion') BETWEEN ? AND ?`)
    .get(request.runId, request.runId, applied + 1, version);
  return later?.versions === version - applied && later.total === later.versions;
}

function runningOwner(connection: CrashRecoveryConnection, repositories: AuthorityRepositories, request: RecoveryRequest) {
  const { runId, claim, expectedVersion } = request;
  const journal = repositories.lifecycleJournal;
  const owner = journal.findDelegationOwner(runId, claim.claimGeneration, expectedVersion);
  if (owner?.operation !== "worker-transition") return false;
  const running = CanonicalWorkerTransitionRequestSchema.parse(owner.request);
  const result = appliedAudit(connection, owner.commandId);
  return running.runId === runId && running.lifecycle.state === "running" && running.lifecycle.workerId === claim.workerId
    && running.claim.workerId === claim.workerId && running.claim.claimGeneration === claim.claimGeneration
    && result?.runId === runId && result.appliedVersion <= expectedVersion
    && (running.expectedVersion === undefined || running.expectedVersion + 1 === result.appliedVersion);
}

const invalidJournal = new Set(["command-row-identity-mismatch", "command-row-outcome-mismatch", "command-row-outcome-missing",
  "run-lifecycle-request-binding-mismatch", "run-lifecycle-request-fence-mismatch", "run-lifecycle-operation-unavailable"]);

function proveEarlierPark(connection: CrashRecoveryConnection, repositories: AuthorityRepositories, run: RunRecord) {
  const { lifecycle, envelope } = run;
  if (lifecycle.state !== "parked-write") return "park-missing";
  try {
    const request = crashRequest(connection, run);
    if (request === undefined) return "crash-audit-unproved";
    if (!runningOwner(connection, repositories, request)) return "running-owner-unproved";
    connection.authenticatePristineRetry(run);
    const open = openIntents(repositories.writeIntents.listByRun(envelope.runId));
    const intent = open[0];
    if (open.length !== 1 || intent?.status !== "attempting") return "open-save-unproved";
    if (intent.writeIntentId !== lifecycle.writeIntentId || intent.generation !== lifecycle.intentGeneration) return "park-intent-mismatch";
    return fenceMismatch({ getWriteAttempt: repositories.writeAttempts.get }, intent, run) ?? intent;
  } catch (error) {
    if (error instanceof RunContinuationRefusedError) return "retry-ancestry-unproved";
    if (error instanceof z.ZodError) return "invalid-recovery-record";
    if (error instanceof SyntaxError) return "invalid-recovery-json";
    if (error instanceof Error && invalidJournal.has(error.message)) return "invalid-lifecycle-command";
    throw error;
  }
}

export function repairInterruptedWrite(connection: CrashRecoveryConnection, repositories: AuthorityRepositories, run: RunRecord, lock: RuntimeLifetimeLock) {
  assertRecoveryLock(lock);
  if (run.lifecycle.state !== "parked-write") return "park-missing";
  const proof = proveEarlierPark(connection, repositories, run);
  if (typeof proof === "string") return proof;
  assertRecoveryLock(lock);
  parkLostAttempt(repositories.writeIntents, proof, run.lifecycle.parkedAt);
  return undefined;
}

function parkInterruptedWrite(
  port: Pick<CrashRecoveryConnection, "writeRun"> & Pick<RecoveryRepository, "parkRecheck" | "parkAttempt" | "getWriteAttempt">, current: RunRecord, now: string,
  { unfinished, message }: Readonly<{ unfinished: OpenIntent | undefined; message: string }>,
): RunRecord | undefined {
  if (unfinished === undefined) return undefined;
  if (unfinished.status !== "attempting" && unfinished.status !== "parked") throw new Error("crash-recovery-write-outcome-unproved");
  if (unfinished.status === "attempting") {
    if (fenceMismatch(port, unfinished, current)) throw new Error("crash-recovery-write-outcome-unproved");
    parkLostAttempt(port, unfinished, now);
  }
  if (unfinished.status === "parked" && unfinished.recheck !== undefined) {
    port.parkRecheck({ writeIntentId: unfinished.writeIntentId, generation: unfinished.generation,
      expectedVersion: unfinished.version, commandId: unfinished.recheck.commandId, code: "unknown", message, now,
      authorityReason: deriveWriteAuthorityReason("recovery-probe-unknown", "authority-row", "recheck-worker-crashed") });
  }
  const parked = RunRecordSchema.parse({ ...current, version: current.version + 1, updatedAt: now,
    lifecycle: { state: "parked-write", writeIntentId: unfinished.writeIntentId, intentGeneration: unfinished.generation,
      parkedAt: now, code: "unknown", message } });
  port.writeRun(parked);
  return parked;
}

function settleCrashedRun(
  connection: CrashRecoveryConnection, repositories: Pick<RecoveryRepository, "listIntents" | "writeRunIds">,
  current: RunRecord, request: RecoveryRequest,
): RunRecord {
  const code = "RUN_INTERRUPTED_BY_CRASH", summary = ERROR_CATALOG[code].text;
  const failure = FailureRecordSchema.parse({ diagnosticSafetyVersion: 1,
    failureId: lifecycleCommandId("crash-failure", request.commandId),
    fingerprint: sha256Hex(`hrauto:failure-class:v1\0${current.envelope.workflow}\0absent-node\0absent-task\0${code}`),
    runId: current.envelope.runId, traceId: current.envelope.traceId, attempt: current.envelope.attempt,
    workflowId: current.envelope.workflow, code, summary, transient: false,
    writeState: settledWriteState(repositories.writeRunIds(current.envelope).flatMap(id => repositories.listIntents(id))),
    causeChain: [{ code, summary, role: "primary", transient: false }],
    remediation: [{ kind: "operator-action", message: summary }], occurredAt: request.now });
  const authorization = FailureTerminalAuthorizationRecordSchema.parse({ kind: "failed", runId: current.envelope.runId,
    workflowId: current.envelope.workflow, attempt: current.envelope.attempt, descriptorVersion: current.envelope.descriptorVersion,
    contractFingerprint: current.envelope.contractFingerprint, expectedVersion: current.version, claim: request.claim,
    authorizedAt: request.now, failureId: failure.failureId });
  connection.assertAuthorizationMatchesRun(authorization, current);
  const { pause: _pause, ...settled } = current;
  const terminal = RunRecordSchema.parse({ ...settled, version: current.version + 1, updatedAt: request.now, completion: completionFromAuthorization(authorization),
    lifecycle: { state: "terminal", outcome: "failed", endedAt: request.now, failureId: failure.failureId,
      errorSummary: summary, diagnosticSafetyVersion: 1 } });
  const violation = runTransitionViolation(current.lifecycle, terminal.lifecycle);
  if (violation !== undefined) throw new Error(`crash-recovery-transition-refused: ${violation}`);
  connection.insertFailure(failure);
  connection.afterFailureStorageStep("failure");
  connection.insertRunResult(createRunTerminalEvidenceResult(terminal, { kind: "failed-evidence", authorization,
    failureDigest: deriveTerminalFailureDigest(failure) }), terminal);
  connection.afterFailureStorageStep("result");
  connection.writeRun(terminal);
  connection.afterFailureStorageStep("run");
  connection.assertAuthorizationConsequence(authorization, terminal);
  return terminal;
}

export function recoverCrashedRun(connection: CrashRecoveryConnection, input: unknown, lock: RuntimeLifetimeLock): RunRecord {
  const request = CanonicalCrashRecoveryRequestSchema.parse(input);
  return connection.transaction(repositories => {
    const current = connection.readRun(request.runId), claim = current === undefined ? undefined : runClaim(current);
    if (current === undefined || current.version !== request.expectedVersion || claim?.workerId !== request.claim.workerId
      || claim.claimGeneration !== request.claim.claimGeneration || Date.parse(request.now) < Date.parse(current.envelope.enqueuedAt)) throw new Error("crash-recovery-claim-changed");
    assertRecoveryLock(lock);
    repositories.authenticateRetry(current);
    const open = onlyOpenIntent(repositories.listIntents(request.runId));
    const interrupted = open?.status === "retryable"
      ? { unfinished: withdrawUnusedAbsence(repositories, open, request.now, lock), message: crashMessage("RUN_CRASH_BEFORE_SAVE") }
      : { unfinished: open, message: crashMessage(open?.status === "parked" && open.recheck !== undefined
        ? "RUN_CRASH_BEFORE_SAVE" : "RUN_CRASH_WRITE_UNRESOLVED") };
    const parked = parkInterruptedWrite({ writeRun: connection.writeRun, ...repositories }, current, request.now, interrupted);
    return parked ?? settleCrashedRun(connection, repositories, current, request);
  });
}

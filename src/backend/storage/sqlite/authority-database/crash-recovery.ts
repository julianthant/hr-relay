import type { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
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

function onlyOpenIntent(intents: readonly OpenIntent[]): OpenIntent | undefined {
  const open = intents.filter(intent => intent.status !== "committed" && intent.status !== "observed-present");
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

function parkLostAttempt(port: Pick<RecoveryRepository, "parkAttempt" | "getWriteAttempt">,
  intent: Extract<OpenIntent, { status: "attempting" }>, run: RunRecord, now: string) {
  const { envelope } = run;
  if (intent.runId !== envelope.runId || intent.runAttempt !== envelope.attempt || intent.workflowId !== envelope.workflow
    || intent.itemId !== envelope.itemId) throw new Error("crash-recovery-write-outcome-unproved");
  WriteFenceRecordsSchema.parse({ intent, attempt: port.getWriteAttempt(intent.currentAttemptId) });
  port.parkAttempt({ writeIntentId: intent.writeIntentId, generation: intent.generation, expectedVersion: intent.version,
    code: "unknown", message: crashMessage("RUN_CRASH_WRITE_UNRESOLVED"), now,
    authorityReason: deriveWriteAuthorityReason("interrupted-write", "authority-row", "worker-exited-before-receipt") });
}

function interruptedOwner(repositories: AuthorityRepositories, run: RunRecord) {
  const { runId } = run.envelope;
  const owner = repositories.lifecycleJournal.findDelegationOwner(runId, run.claimGeneration, run.version - 1);
  if (owner?.operation !== "worker-transition") throw new Error("crash-recovery-claim-changed");
  const running = CanonicalWorkerTransitionRequestSchema.parse(owner.request);
  if (running.runId !== runId || running.lifecycle.state !== "running" || running.lifecycle.workerId !== running.claim.workerId
    || Number(running.claim.claimGeneration) !== Number(run.claimGeneration)) throw new Error("crash-recovery-claim-changed");
  return running.claim;
}

function proveInterruptedOwner(repositories: AuthorityRepositories, run: RunRecord) {
  const claim = interruptedOwner(repositories, run);
  const { runId, traceId, attempt } = run.envelope;
  for (let after = 0; ;) {
    const page = repositories.timelineEvents.page({ runId, after, limit: 1000 });
    for (const { payload, source } of page) {
      if (source.kind !== "native" || payload.kind !== "span" || payload.event.t !== "run.claimed") continue;
      const event = payload.event;
      if (event.claimGeneration === claim.claimGeneration && event.workerId === claim.workerId
        && event.runId === runId && event.traceId === traceId && event.attempt === attempt) return;
    }
    const last = page.at(-1);
    if (last === undefined || page.length < 1000) throw new Error("crash-recovery-claim-changed");
    after = last.cursor;
  }
}

export function repairInterruptedWrite(repositories: AuthorityRepositories, run: RunRecord, lock: RuntimeLifetimeLock) {
  const { lifecycle, envelope } = run;
  if (lifecycle.state !== "parked-write" || lifecycle.code !== "unknown" || !lifecycle.message.startsWith("RUN_CRASH_WRITE_UNRESOLVED:")) return;
  assertRecoveryLock(lock);
  const intent = onlyOpenIntent(repositories.writeIntents.listByRun(envelope.runId));
  if (intent?.status !== "attempting" || intent.writeIntentId !== lifecycle.writeIntentId || intent.generation !== lifecycle.intentGeneration) {
    throw new Error("crash-recovery-write-outcome-unproved");
  }
  proveInterruptedOwner(repositories, run);
  parkLostAttempt({ parkAttempt: input => repositories.writeIntents.parkAttempt(input), getWriteAttempt: id => repositories.writeAttempts.get(id) },
    intent, run, lifecycle.parkedAt);
}

function parkInterruptedWrite(
  port: Pick<CrashRecoveryConnection, "writeRun"> & Pick<RecoveryRepository, "parkRecheck" | "parkAttempt" | "getWriteAttempt">, current: RunRecord, now: string,
  { unfinished, message }: Readonly<{ unfinished: OpenIntent | undefined; message: string }>,
): RunRecord | undefined {
  if (unfinished === undefined) return undefined;
  if (unfinished.status !== "attempting" && unfinished.status !== "parked") throw new Error("crash-recovery-write-outcome-unproved");
  if (unfinished.status === "attempting") parkLostAttempt(port, unfinished, current, now);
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

import { refuseInterruptedStarts } from "../commands/command-kernel.js";
import { cancelledSave, closeInterruptedAnswers } from "../../storage/sqlite/cancelled-save.js";
import type { LogoutOperation } from "../../../models/profiles/profile.js";
import { RuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import { AuthoritySourceClosureUnprovedError } from "../../storage/source-closure.js";
import type { RuntimeAdmission } from "../../storage/admission/admission.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { capturedInstantClock, type Clock } from "../../../rules/time/clock.js";
import { searchPartitionDay } from "../../../models/dashboard/search-calendar.js";
import { deriveStableUuid, lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { ParkedWriteAuditMismatchError } from "../../../rules/write-safety/parked-resolution.js";
import { CatalogedError } from "../../../models/failures/cataloged-error.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import { hasStartupResume, requireLifecycleApplied, RunRecordService } from "./run-record-service.js";

export class StartupCrashRecoveryRefusedError extends CatalogedError<"STARTUP_CRASH_RECOVERY_REFUSED"> {
  constructor(cause: unknown) {
    super("STARTUP_CRASH_RECOVERY_REFUSED", { disposition: "refused", retryable: false, wireText: "catalog" }, undefined, { cause });
  }
}

type CleanupCode = "RUN_CRASH_RESOURCES_RELEASED" | "RUN_STALE_QUEUE_CANCELLED" | "RUN_CRASH_WRITE_UNRESOLVED" | "RUN_CRASH_BEFORE_SAVE" | "RUN_SIGN_IN_HOLD_CANCELLED"
  | "RUN_STOPPED_WRITE_RECOVERY_UNPROVED";

function parkedCrashCode(lifecycle: Extract<RunRecord["lifecycle"], { state: "parked-write" }>): CleanupCode {
  return lifecycle.message.startsWith("RUN_CRASH_BEFORE_SAVE:") ? "RUN_CRASH_BEFORE_SAVE" : "RUN_CRASH_WRITE_UNRESOLVED";
}

export function appendRecoveryNotification(repositories: AuthorityRepositories, code: CleanupCode, identity: unknown, { now, runId }: { now: string; runId?: string | undefined }): void {
  const fingerprint = sha256Hex(canonicalJsonStringify({ code, identity }));
  if (repositories.notifications.findByDedupe(LOCAL_OPERATOR_ACTOR_ID, fingerprint) !== undefined) return;
  repositories.notifications.create({ notificationId: lifecycleCommandId("startup-notification", fingerprint),
    actorId: LOCAL_OPERATOR_ACTOR_ID, dedupeFingerprint: fingerprint, trigger: "storage", channel: "ping", status: "unread",
    snooze: { state: "not-snoozed" }, title: code, summary: ERROR_CATALOG[code].text,
    links: runId === undefined ? [{ kind: "storage", diagnosticFingerprint: fingerprint }] : [{ kind: "run", runId }],
    count: 1, lastSeenAt: now, version: 1, createdAt: now, updatedAt: now });
}

export function reconcileStoppedLogout(database: AuthorityDatabase, operation: LogoutOperation, lifetime: RuntimeLifetimeLock): void {
  const settlement = operation.settlement;
  if (settlement === undefined) throw new Error("profile-logout-settlement-unprepared");
  const clock = capturedInstantClock(settlement.stoppedAt);
  let sequence = 0;
  const lifecycle = new RunRecordService({ database, clock, lifecycleEventProcessId: settlement.processId,
    ids: { uuid: () => deriveStableUuid(`logout:${operation.operationId}`, String(sequence++)) },
    publishQueued: () => { throw new Error("profile-logout-cannot-enqueue"); } });
  for (const request of settlement.requests) {
    const run = requireLifecycleApplied(lifecycle.recoverCrash(request, lifetime));
    if (run.lifecycle.state === "parked-write") appendRecoveryNotification(database.authority, parkedCrashCode(run.lifecycle),
      { runId: request.runId, version: request.expectedVersion }, { now: settlement.stoppedAt, runId: request.runId });
  }
  for (const released of database.runLifecycle.releaseHeldSessionLeases(lifetime, settlement.stoppedAt)) {
    appendRecoveryNotification(database.authority, "RUN_CRASH_RESOURCES_RELEASED", released, { now: settlement.stoppedAt });
  }
}

type RecoveryInput = Readonly<{ machine: RuntimeAdmission; admission: RuntimeAdmission; database: AuthorityDatabase;
  lifecycle: RunRecordService; clock: Clock; lock: RuntimeLifetimeLock }>;

function compareRunId(left: RunRecord, right: RunRecord): number {
  const leftId = left.envelope.runId, rightId = right.envelope.runId;
  return leftId < rightId ? -1 : leftId > rightId ? 1 : 0;
}

function waitingWriteRuns(input: RecoveryInput, repositories: AuthorityRepositories) {
  const unresolved = repositories.writeIntents.listUnresolved();
  const runIds = new Set<string>();
  const inspected = new Set<string>();
  for (const intent of unresolved) {
    if (intent.status === "parked") runIds.add(intent.runId);
    else if (!inspected.has(intent.runId) && repositories.runs.get(intent.runId)?.lifecycle.state === "parked-write") {
      const { runId } = intent;
      inspected.add(runId);
      const refusal = input.database.runLifecycle.repairInterruptedWrite(runId, input.lock);
      if (refusal !== undefined) appendRecoveryNotification(repositories, "RUN_STOPPED_WRITE_RECOVERY_UNPROVED",
        { runId, park: "interrupted" }, { now: input.clock.now().toISOString(), runId });
    }
  }
  return runIds;
}

function restoreStoppedWrites(input: RecoveryInput, repositories: AuthorityRepositories): void {
  for (const runId of waitingWriteRuns(input, repositories)) {
    const run = repositories.runs.get(runId);
    if (run?.cancelRequested !== true || (run.lifecycle.state !== "queued"
      && !(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled"))) continue;
    if (repositories.lifecycleJournal.findCancellation(runId) !== undefined && cancelledSave(repositories, run) !== undefined) continue;
    try {
      if (input.lifecycle.recoverStoppedWrite(run, input.lock)) continue;
    } catch (error) {
      if (!(error instanceof ParkedWriteAuditMismatchError)) throw error;
    }
    appendRecoveryNotification(repositories, "RUN_STOPPED_WRITE_RECOVERY_UNPROVED", { runId, version: run.version },
      { now: input.clock.now().toISOString(), runId });
  }
}

export function reconcileStartupCrash(input: RecoveryInput): void {
  reconcileInterruptedRuns(input, input.lock);
}

export function reconcileStoppedStartupCrash(input: RecoveryInput): void {
  reconcileInterruptedRuns(input, input.lock, undefined, true);
}

export function reconcileExitedWorker(input: RecoveryInput & { workerId: string }): void {
  reconcileInterruptedRuns(input, input.lock, input.workerId);
}

function isStalePristineQueue(repositories: AuthorityRepositories, run: RunRecord, clock: Clock): boolean {
  return run.lifecycle.state === "queued" && run.pause === undefined && run.claimGeneration === 0
    && searchPartitionDay(new Date(run.envelope.enqueuedAt)) < searchPartitionDay(clock.now())
    && !hasStartupResume(repositories, run.envelope.runId, run.version);
}

function reconcileInterruptedRuns(input: RecoveryInput, lock: RuntimeLifetimeLock,
  workerId?: string, stopped = false): void {
  const { machine, admission, database, lifecycle, clock } = input;
  const notify = (code: CleanupCode, identity: unknown, runId?: string) => appendRecoveryNotification(database.authority, code, identity, { now: clock.now().toISOString(), runId });

  try {
    if (stopped) admission.stopped.assertStoppedProfile(admission.machine.maintenanceOperation()); else admission.assertProfileRuntime();
    machine.assertLive();
    if (!(lock instanceof RuntimeLifetimeLock)) throw new Error("crash-recovery-lock-required");
    lock.assertHeld();
    if (machine.lifetime !== lock || admission.lifetime !== lock) throw new Error("crash-recovery-controller-mismatch");
    database.withAuthorityTransaction(repositories => {
      closeInterruptedAnswers(repositories, clock.now().toISOString(), workerId);
      if (workerId === undefined) {
        refuseInterruptedStarts(repositories, clock);
        restoreStoppedWrites(input, repositories);
      }
      const runs = workerId === undefined
        ? repositories.runs.listNonTerminal().toSorted(compareRunId)
        : repositories.runs.listByWorker(workerId);
      for (const run of runs) {
        const claim = runClaim(run);
        if (claim !== undefined) {
          if (workerId !== undefined && claim.workerId !== workerId) continue;
          const result = requireLifecycleApplied(lifecycle.recoverCrash({ commandId: lifecycleCommandId("startup-crash", { runId: run.envelope.runId, version: run.version, claim }),
            runId: run.envelope.runId, expectedVersion: run.version, claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration },
            now: clock.now().toISOString() }, lock));
          if (result.lifecycle.state === "parked-write") notify(parkedCrashCode(result.lifecycle), { runId: run.envelope.runId, version: run.version }, run.envelope.runId);
        } else if (workerId === undefined && isStalePristineQueue(repositories, run, clock)) {
          database.runLifecycle.assertPristineQueuedRun(run.envelope.runId, run.version);
          requireLifecycleApplied(lifecycle.transition({ commandId: lifecycleCommandId("startup-stale-queue", { runId: run.envelope.runId, version: run.version }),
            runId: run.envelope.runId, expectedVersion: run.version,
            lifecycle: { state: "terminal", outcome: "cancelled", endedAt: clock.now().toISOString(), errorSummary: `RUN_STALE_QUEUE_CANCELLED: ${ERROR_CATALOG.RUN_STALE_QUEUE_CANCELLED.text}` } }));
          notify("RUN_STALE_QUEUE_CANCELLED", run.envelope.runId, run.envelope.runId);
        }
      }
      const released = workerId === undefined ? database.runLifecycle.releaseHeldSessionLeases(lock, clock.now().toISOString())
        : database.runLifecycle.settleInterruptedWorker(lock, workerId, clock.now().toISOString());
      for (const lease of released) notify("RUN_CRASH_RESOURCES_RELEASED", lease);
    });
  } catch (cause) {
    if (cause instanceof AuthoritySourceClosureUnprovedError) throw cause;
    throw new StartupCrashRecoveryRefusedError(cause);
  }
}

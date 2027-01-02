import { queuedCheckControl, queuedWriteRecheck, restoreColdPreflightRechecks } from "./held-write-recheck.js";
import type { z } from "zod";
import type { RunExistence } from "../../../models/config/authority.js";
import { runClaim, runTransitionViolation, type RunRecord } from "../../../models/run/record.js";
import { interruptTransition, pendingInterruptOf } from "../../../rules/runs/run-interrupt.js";
import { WorkerControlRefusal } from "../../../models/run/worker-control.js";
import { CanonicalCrashRecoveryRequestSchema } from "../../../models/run/worker.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { startupResumeCommandId } from "../../../rules/commands/lifecycle-command-id.js";
import { deriveWriteAuthorityReason } from "../../../rules/write-safety/write-authority-reason.js";
import { authorizeWorkflowDelegationRefresh, workflowDelegationAccounting } from "../../../workflow-kit/workflow.js";
import { RuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateDelegationResume, captureDelegationResume } from "../../storage/sqlite/delegation-retry-lineage.js";
import { captureRunContinuation, RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { canRestoreQueuedWrite } from "../../storage/sqlite/write-answer-authority.js";
import { ApplicationAdmissionRefusedError, CanonicalAcknowledgePauseRequestSchema, CanonicalPauseRequestSchema, CanonicalWorkerTransitionRequestSchema } from "../../storage/sqlite/run-store-contracts.js";
import { authenticateWorkbookReferenceExecution } from "../workbooks.js";
import { journalRun, refused, RunLifecycleRefusedError } from "./run-lifecycle-outcome.js";
import { cancelClaim } from "./run-terminalization.js";
import { RunHistory } from "./run-history.js";
import type { LifecycleJournalInspection } from "./run-journal.js";
import type { RunMutationOutcome, RunRecordOperationPort, RunRecordServiceDependencies } from "./run-record-service.js";

export function ownerLostRefusal(error: unknown): unknown {
  return error instanceof WorkerControlRefusal && error.message === "worker-execution-lost"
    ? new RunLifecycleRefusedError(refused({ reason: "lost" }), { cause: error }) : error;
}

export abstract class RunInterrupts extends RunHistory {
  readonly #operationPort: RunRecordOperationPort;

  constructor(port: RunRecordOperationPort, ...args: ConstructorParameters<typeof RunHistory>) {
    super(...args);
    this.#operationPort = port;
  }

  protected heldRecheckRestore(repositories: AuthorityRepositories, now: string) {
    return { repositories, dependencies: this.dependencies, now, journal: {
      inspectJournal: this.inspectJournal.bind(this), recordJournal: this.recordJournal.bind(this),
      transitionRun: this.#operationPort.transitionRun.bind(this.#operationPort),
    } };
  }

  static coldPreflightRecheckPort(service: RunInterrupts) {
    const { database, clock } = service.dependencies;
    return Object.freeze({ restoreColdPreflightRechecks: (candidates: readonly RunRecord[], homeWorkflow: string) =>
      database.withAuthorityTransaction(repositories =>
        restoreColdPreflightRechecks(service.heldRecheckRestore(repositories, clock.now().toISOString()), candidates, homeWorkflow)) });
  }

  assertCurrentExecution(input: unknown): void {
    try { this.dependencies.database.runLifecycle.assertCurrentExecution(input); }
    catch (error) { throw ownerLostRefusal(error); }
  }

  workerTransition(input: unknown): RunMutationOutcome {
    const request = CanonicalWorkerTransitionRequestSchema.parse(input);
    return this.dependencies.database.withAuthorityTransaction((repositories): RunMutationOutcome => {
      const journal = this.inspectJournal(repositories, "worker-transition", request, {
        kind: "claim",
        workerId: request.claim.workerId,
        claimGeneration: request.claim.claimGeneration,
      });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayRun(journal.result);
      const current = this.read(request.runId);
      if (current.state !== "present") return refused({ reason: "lost" });
      if (request.expectedVersion !== undefined && current.run.version !== request.expectedVersion) return refused({ reason: "lost" });
      const held = runClaim(current.run);
      if (held === undefined || held.workerId !== request.claim.workerId
        || held.claimGeneration !== request.claim.claimGeneration) return refused({ reason: "lost" });
      const denied = workerRefusal(current.run, request, held.workerId);
      if (denied !== undefined) return denied;
      this.assertCurrentExecution({ runId: request.runId, claim: request.claim });
      if (request.lifecycle.state === "validating" || request.lifecycle.state === "running") {
        authenticateWorkbookReferenceExecution(repositories, current.run);
      }
      const result = this.#operationPort.transitionRun(repositories, { runId: request.runId, claim: request.claim,
        expectedVersion: current.run.version, lifecycle: request.lifecycle,
        now: this.dependencies.clock.now().toISOString() });
      if (result.state === "conflict") return refused({ reason: "lost" });
      this.recordJournal(repositories, journal.command, journalRun(result.run), current.run.lifecycle);
      return { state: "applied", run: result.run };
    });
  }

  recoverCrash(input: unknown, lock: RuntimeLifetimeLock): RunMutationOutcome {
    const request = CanonicalCrashRecoveryRequestSchema.parse(input);
    if (!(lock instanceof RuntimeLifetimeLock)) throw new Error("crash-recovery-lock-required");
    lock.assertHeld();
    return this.dependencies.database.withAuthorityTransaction(repositories => {
      const journal = this.inspectJournal(repositories, "recover-crash", request, {
        kind: "terminal", expectedVersion: request.expectedVersion, ...request.claim });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayRun(journal.result);
      const previous = this.read(request.runId);
      if (previous.state !== "present") return refused({ reason: "lost" });
      const held = runClaim(previous.run);
      if (previous.run.version !== request.expectedVersion || held === undefined || held.workerId !== request.claim.workerId
        || held.claimGeneration !== request.claim.claimGeneration || Date.parse(request.now) < Date.parse(previous.run.envelope.enqueuedAt)) {
        throw new Error("crash-recovery-claim-changed");
      }
      if (previous.run.cancelRequested === true && repositories.writeIntents.listByRun(request.runId)
        .every(intent => intent.status === "committed" || intent.status === "observed-present" || intent.status === "retryable")) {
        const cancelled = cancelClaim(this.dependencies, this.#operationPort, repositories, { kind: "cancelled", commandId: request.commandId,
          runId: request.runId, expectedVersion: request.expectedVersion, claim: request.claim, endedAt: request.now });
        if (cancelled.state !== "applied") return cancelled;
        this.recordJournal(repositories, journal.command, journalRun(cancelled.run), previous.run.lifecycle);
        return cancelled;
      }
      const run = this.dependencies.database.runLifecycle.recoverCrashedRun(request, lock);
      this.recordJournal(repositories, journal.command, journalRun(run), previous.run.lifecycle);
      return { state: "applied", run };
    });
  }

  recoverStoppedWrite(run: RunRecord, lock: RuntimeLifetimeLock): boolean {
    if (!(lock instanceof RuntimeLifetimeLock)) throw new Error("stopped-write-recovery-lock-required");
    lock.assertHeld();
    const { runId } = run.envelope;
    return this.dependencies.database.withAuthorityTransaction(repositories => {
      const unresolved = repositories.writeIntents.listOwned(runId).filter(intent => intent.status === "parked" || intent.status === "attempting");
      const [intent] = unresolved;
      if (unresolved.length !== 1 || intent?.status !== "parked" || intent.recheck === undefined || !canRestoreQueuedWrite(repositories, run, intent)) return false;
      const { writeIntentId, generation: intentGeneration } = intent;
      const now = this.dependencies.clock.now().toISOString();
      const commandId = lifecycleCommandId("recover-stopped-write", { runId, version: run.version });
      const message = "The earlier stop prevented Relay from checking this save. Answer again to check it.";
      const lifecycle = { state: "parked-write", writeIntentId, intentGeneration, parkedAt: now, code: "unknown", message } as const;
      const request = { runId, expectedVersion: run.version, lifecycle };
      const journal = this.inspectJournal(repositories, "transition", { ...request, commandId }, { kind: "version", expectedVersion: run.version });
      if (journal.state !== "new") throw new Error("stopped-write-recovery-journal-conflict");
      repositories.writeIntents.parkRecheck({ writeIntentId, generation: intentGeneration, expectedVersion: intent.version,
        commandId: intent.recheck.commandId, code: lifecycle.code, message, now,
        authorityReason: deriveWriteAuthorityReason("recovery-probe-unknown", "authority-row", "recheck-blocked-by-earlier-stop") });
      const result = this.#operationPort.transitionRun(repositories, { ...request, now });
      if (result.state !== "applied") throw new Error("stopped-write-recovery-version-conflict");
      this.recordJournal(repositories, journal.command, journalRun(result.run), run.lifecycle);
      return true;
    });
  }

  pause(input: unknown): RunMutationOutcome | RunExistence {
    return this.changePause(input, "pause");
  }

  resumePaused(input: unknown): RunMutationOutcome | RunExistence {
    return this.changePause(input, "resume");
  }

  private changePause(input: unknown, operation: "pause" | "resume"): RunMutationOutcome | RunExistence {
    const request = CanonicalPauseRequestSchema.parse(input);
    return this.dependencies.database.withAuthorityTransaction(repositories => {
      const source = this.read(request.runId);
      const journaled = repositories.lifecycleJournal.getCommand(request.commandId);
      const withdrawn = isWithdrawal(operation, journaled, source);
      const journal = this.inspectJournal(repositories, withdrawn ? "pause" : operation, request, { kind: "version", expectedVersion: request.expectedVersion });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayRun(journal.result);
      if (source.state !== "present") return source;
      const current = source.run;
      if (current.version !== request.expectedVersion) return refused({ reason: "conflict", currentVersion: current.version });
      const checkRefusal = checkInterruptRefusal(repositories, current, request, { operation, resolve: this.dependencies.resolveDescriptor });
      if (checkRefusal !== undefined) return checkRefusal;
      const next = interruptTransition(current, { kind: operation });
      if (source.disposition !== "live" || next.state === "refused" && next.reason !== "not-paused") return refused({ reason: "invalid-state" });
      const admission = operation === "resume" ? repositories.runs.admission() : undefined;
      if (resumeBlocked(admission)) return refused({ reason: "policy-refused" });
      if (next.state === "refused") return refused({ reason: "invalid-state" });
      if (next.interrupt === pendingInterruptOf(current)) {
        this.recordJournal(repositories, journal.command, journalRun(current));
        return { state: "applied" as const, run: current };
      }
      return this.#applyInterrupt(repositories, request, current, { operation, withdrawn, admission, next, journal });
    });
  }

  #applyInterrupt(repositories: AuthorityRepositories, request: PauseRequest, current: RunRecord,
    context: { operation: "pause" | "resume"; withdrawn: boolean; admission: Admission | undefined;
      next: Extract<ReturnType<typeof interruptTransition>, { state: "applied" }>; journal: NewJournal }) {
    const { operation, withdrawn, admission, next, journal } = context;
    const evidence = resumeEvidence(repositories, request, operation, withdrawn);
    if (evidence === undefined) return refused({ reason: "policy-refused" });
    const now = this.dependencies.clock.now().toISOString();
    const { accountingResume, resumeAuthorization } = this.#resumeAccounting(repositories, current, request, operation === "resume" && evidence.length > 0);
    if (admission !== undefined && admission.state !== "open") {
      const runtime = repositories.runtimeConfig.get();
      if (runtime === undefined) throw new ApplicationAdmissionRefusedError("application-runtime-unavailable");
      repositories.runs.releaseQuitAdmission({ commandId: lifecycleCommandId("quit-admission-release", request.commandId),
        runtimeGeneration: runtime.generation, releases: admission.commandId });
    }
    const result = repositories.runs.setPause({ runId: request.runId, expectedVersion: request.expectedVersion, now,
      ...(operation === "resume" && !accountingResume && !withdrawn ? { continuation: captureRunContinuation(repositories, current) } : {}),
      pause: next.interrupt === "paused" ? { state: "paused", requestedAt: now, pausedAt: now, commandId: request.commandId, origin: request.origin ?? "operator" }
        : next.interrupt === "pause-requested" ? { state: "requested", requestedAt: now, commandId: request.commandId, origin: request.origin ?? "operator" } : undefined },
      accountingResume ? resumeAuthorization : undefined);
    if (result.state === "conflict") return refused({ reason: "conflict", currentVersion: result.currentVersion });
    this.recordJournal(repositories, journal.command, journalRun(result.run));
    return { state: "applied" as const, run: result.run };
  }

  #resumeAccounting(repositories: AuthorityRepositories, current: RunRecord, request: PauseRequest, resumed: boolean) {
    const resumeDescriptor = resumed
      ? this.dependencies.resolveDescriptor?.(current.envelope.workflow) : undefined;
    if (resumed && resumeDescriptor === undefined)
      throw new RunContinuationRefusedError("delegation-resume-definition-unavailable");
    const resumeAuthorization = resumeDescriptor === undefined ? undefined : authorizeWorkflowDelegationRefresh(resumeDescriptor, current);
    const accounting = resumeAuthorization === undefined ? undefined : workflowDelegationAccounting(resumeAuthorization, current);
    const accountingResume = accounting !== undefined && repositories.dependencies.groups(request.runId).some(({ group }) =>
      group.invocation.nodeId === accounting.joinNodeId && group.children.some(member => member.attempt === "retry"));
    return { accountingResume, resumeAuthorization };
  }

  acknowledgePause(input: unknown): RunMutationOutcome {
    const request = CanonicalAcknowledgePauseRequestSchema.parse(input);
    return this.dependencies.database.withAuthorityTransaction(repositories => {
      const journal = this.inspectJournal(repositories, "acknowledge-pause", request, { kind: "claim", ...request.claim });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayRun(journal.result);
      const source = this.read(request.runId);
      const next = source.state === "present" ? interruptTransition(source.run, { kind: "acknowledge-pause" }) : undefined;
      if (source.state !== "present" || next?.state !== "applied") return refused({ reason: "invalid-state" });
      this.assertCurrentExecution({ runId: request.runId, claim: request.claim });
      if (repositories.writeIntents.listByRun(request.runId).some(intent => intent.status === "attempting")) {
        return refused({ reason: "illegal-transition", from: source.run.lifecycle.state, to: "queued",
          message: "a pause cannot release a claim over an unfinished write" });
      }
      const now = this.dependencies.clock.now().toISOString();
      const pause = next.interrupt === "paused" && source.run.pause !== undefined ? { ...source.run.pause, state: "paused" as const, pausedAt: now } : undefined;
      const result = repositories.runs.setPause({ runId: request.runId, claim: request.claim, expectedVersion: source.run.version, now, acknowledge: true, pause });
      if (result.state === "conflict") return refused({ reason: "lost" });
      this.recordJournal(repositories, journal.command, journalRun(result.run));
      return { state: "applied" as const, run: result.run };
    });
  }

}

type PauseRequest = z.infer<typeof CanonicalPauseRequestSchema>;
type Admission = ReturnType<AuthorityRepositories["runs"]["admission"]>;
type NewJournal = Extract<LifecycleJournalInspection, { state: "new" }>;

function checkInterruptRefusal(repositories: AuthorityRepositories, current: RunRecord, request: PauseRequest,
  { operation, resolve }: { operation: "pause" | "resume"; resolve: RunRecordServiceDependencies["resolveDescriptor"] }) {
  if (!queuedWriteRecheck(repositories, current)) return undefined;
  if (operation === "pause") return request.origin === "shutdown" || request.origin === "sign-out" ? undefined : refused({ reason: "policy-refused" });
  if (queuedCheckControl(repositories, current, resolve?.(current.envelope.workflow)) === "resume") return undefined;
  const startup = current.pause?.origin === "shutdown" && request.commandId === startupResumeCommandId(request.runId, request.expectedVersion);
  return refused({ reason: startup ? "unresolved-write" : "policy-refused" });
}

function resumeBlocked(admission: Admission | undefined) {
  return admission !== undefined && admission.state !== "open" && admission.hold !== "quit";
}

function isWithdrawal(operation: string, journaled: ReturnType<AuthorityRepositories["lifecycleJournal"]["getCommand"]>, source: RunExistence) {
  return operation === "resume" && (journaled === undefined
    ? source.state === "present" && pendingInterruptOf(source.run) === "pause-requested"
    : "kind" in journaled && journaled.kind === "run-lifecycle" && journaled.operation === "pause");
}

function resumeEvidence(repositories: AuthorityRepositories, request: PauseRequest, operation: string, withdrawn: boolean) {
  const retryEvidence = operation === "resume" ? captureDelegationResume(repositories, request.runId) : [];
  if (retryEvidence === undefined) return undefined;
  if (withdrawn && retryEvidence.length > 0 && repositories.dependencies.readiness(request.runId, "join").state === "blocked") return undefined;
  const delegationResumed = withdrawn ? [] : retryEvidence;
  if (delegationResumed.length > 0 && !authenticateDelegationResume(repositories, request, delegationResumed)) return undefined;
  return delegationResumed;
}

function workerRefusal(run: RunRecord, request: z.infer<typeof CanonicalWorkerTransitionRequestSchema>, workerId: string) {
  const violation = runTransitionViolation(run.lifecycle, request.lifecycle);
  if (violation !== undefined || request.lifecycle.state === "terminal"
    || ("workerId" in request.lifecycle && request.lifecycle.workerId !== workerId)) {
    return refused({ reason: "illegal-transition", from: run.lifecycle.state,
      to: request.lifecycle.state, message: violation === undefined ? "worker transition cannot replace ownership or settle" : violation });
  }
}

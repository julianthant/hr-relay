import { z } from "zod";
import type { RunExistence, RunRecordRefusal } from "../../../models/config/authority.js";
import type { DeletedRunRecord } from "../../../models/run/deleted-run.js";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import type { RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandRecordSchema } from "../../../rules/commands/commands.js";
import { lifecycleCommandId, type IdFactory } from "../../../rules/identity/identifiers.js";
import type { Clock } from "../../../rules/time/clock.js";
import { hasPendingParkedWriteRecheck } from "../../../rules/write-safety/parked-resolution.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { assertCanonicalRunCommandScope } from "../../storage/sqlite/command-record-row.js";
import {
  CanonicalClaimNextRequestSchema, CanonicalCreateRunRequestSchema, type CanonicalFailureTerminalizeRequestSchema,
  type CanonicalPauseRequestSchema, CanonicalRenewClaimRequestSchema, type CanonicalSuccessTerminalizeRequestSchema,
  CanonicalTransitionRequestSchema, CanonicalWriteResolutionTransitionRequestSchema,
} from "../../storage/sqlite/run-store-contracts.js";
import { claimCandidateEligible } from "./run-claim-admission.js";
import { journalRun, refused, RunLifecycleRefusedError } from "./run-lifecycle-outcome.js";
import { terminalDependencyRefusal } from "./run-terminalization.js";
import { claimSettlingCancellations } from "./queued-cancellation.js";
import { restoreColdPreflightRechecks, restoreHeldWriteRecheck } from "./held-write-recheck.js";
import { RunDelegation } from "./run-delegation.js";
import { ownerLostRefusal } from "./run-interrupts.js";
import type { LifecycleOperation, LifecycleFence, LifecycleJournalInspection } from "./run-journal.js";
import { cancellationOrigin, cascadeMembers, transitionRefusal, verifyResolution, TERMINAL_SELF_EDGE_REFUSAL,
  type StateChange, type Transition } from "./run-transition-policy.js";

export const CreateRunRequestSchema = CanonicalCreateRunRequestSchema;
export type CreateRunRequest = z.input<typeof CreateRunRequestSchema>;
export type RelatedRunChange = Readonly<{ runId: RunRecord["envelope"]["runId"]; before: number; after: number }>;
export type RunMutationOutcome =
  | Readonly<{ state: "applied" | "applied-already"; run: RunRecord; relatedRunChanges?: readonly RelatedRunChange[] }>
  | Readonly<{ state: "applied-already"; tombstone: DeletedRunRecord; appliedVersion: number }>
  | Readonly<{ state: "refused"; refusal: RunRecordRefusal }>;
export type RunDeletionOutcome =
  | Readonly<{ state: "deleted"; tombstones: readonly DeletedRunRecord[] }>
  | Readonly<{ state: "applied-already"; tombstones: readonly DeletedRunRecord[] }>
  | Readonly<{ state: "refused"; refusal: RunRecordRefusal }>
  | RunExistence;
export type RunPurgeOutcome =
  | Readonly<{ state: "purged" | "applied-already"; evidenceClass: "diagnostic-bundle"; purged: number }>
  | Readonly<{ state: "refused"; refusal: RunRecordRefusal }>;
export type WorkerRunLifecyclePort = Pick<RunRecordService,
  "claimNext" | "renewClaim" | "workerTransition" | "acknowledgePause" | "terminalize" | "requeue" | "admitDelegation" | "assertCurrentExecution" | "delegationRetryExecution">;

export interface RunContinuationPort {
  transition(input: z.input<typeof CanonicalWriteResolutionTransitionRequestSchema>): RunMutationOutcome | RunExistence;
}

export function workerRunLifecyclePort(service: RunRecordService): WorkerRunLifecyclePort {
  return Object.freeze({
    acknowledgePause: service.acknowledgePause.bind(service),
    claimNext: service.claimNext.bind(service), renewClaim: service.renewClaim.bind(service),
    workerTransition: service.workerTransition.bind(service), terminalize: service.terminalize.bind(service),
    requeue: service.requeue.bind(service),
    admitDelegation: service.admitDelegation.bind(service),
    assertCurrentExecution: service.assertCurrentExecution.bind(service),
    delegationRetryExecution: service.delegationRetryExecution.bind(service),
  });
}

export function runContinuationPort(service: RunRecordService): RunContinuationPort {
  return Object.freeze({ transition: (input: z.input<typeof CanonicalWriteResolutionTransitionRequestSchema>) =>
    service.transition(CanonicalWriteResolutionTransitionRequestSchema.parse(input)) });
}
export { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
export { requireLifecycleApplied, RunLifecycleRefusedError } from "./run-lifecycle-outcome.js";
export { hasStartupResume, resumeSystemPausedRuns } from "./system-paused-runs.js";
export { ownerLostRefusal } from "./run-interrupts.js";
export function isOwnerLost(error: unknown): error is RunLifecycleRefusedError {
  return error instanceof RunLifecycleRefusedError && error.outcome.state === "refused" && error.outcome.refusal.reason === "lost";
}

export function rethrowIfOwnerLost(error: unknown): void {
  if (isOwnerLost(error)) throw error;
}
export type RunRecoveryOutcome = RunMutationOutcome | RunExistence | Readonly<{
  state: "recovery-required"; run: RunRecord; writeIntentId: string; intentGeneration: number;
  parked: boolean; message: string;
}>;
export interface RunQueuedPublication { readonly title: string; readonly subtitle?: string; readonly actorId: string; }

export type RunRecordServiceDependencies = Readonly<{
  database: AuthorityDatabase;
  clock: Clock;
  ids: IdFactory;
  lifecycleEventProcessId?: number;
  publishQueued: (run: RunRecord, publication?: RunQueuedPublication) => void;
  admitQueuedRun?: (run: RunRecord) => void;
  resolveDescriptor?: (workflowId: string) => AnyWorkflowDescriptor | undefined;
}>;
export interface RunRecordOperationPort {
  readonly ownerLostRefusal: typeof ownerLostRefusal;
  read(runId: string): RunExistence;
  inspectJournal(repositories: AuthorityRepositories, operation: LifecycleOperation, request: unknown, fence: LifecycleFence): LifecycleJournalInspection;
  recordJournal(repositories: AuthorityRepositories, command: z.infer<typeof RunLifecycleCommandRecordSchema>,
    result: z.input<typeof RunLifecycleCommandAuditRecordSchema>["result"]): void;
  replayRun(result: z.infer<typeof RunLifecycleCommandAuditRecordSchema>["result"]): RunMutationOutcome;
  transitionRun(repositories: AuthorityRepositories, request: unknown): ReturnType<AuthorityRepositories["runs"]["transition"]>;
  enqueue(repositories: AuthorityRepositories, run: RunRecord): void;
  terminalizeFailure(descriptor: AnyWorkflowDescriptor, request: z.infer<typeof CanonicalFailureTerminalizeRequestSchema>["terminal"]):
    ReturnType<AuthorityDatabase["runLifecycle"]["terminalizeFailure"]>;
  terminalizeSuccess(request: z.infer<typeof CanonicalSuccessTerminalizeRequestSchema>["terminal"], factoryAuthorization?: object):
    ReturnType<AuthorityDatabase["runLifecycle"]["terminalizeSuccess"]>;
  pause(request: z.input<typeof CanonicalPauseRequestSchema>): RunMutationOutcome | RunExistence;
}
type Context = {
  repositories: AuthorityRepositories;
  current: Extract<RunExistence, { state: "present" }>;
  journal: Extract<LifecycleJournalInspection, { state: "new" }>;
};

export class RunRecordService extends RunDelegation {
  constructor(dependencies: RunRecordServiceDependencies, hooks?: Readonly<{ afterCreateReservation?: () => void }>) {
    super({
      ownerLostRefusal,
      read: runId => this.read(runId),
      inspectJournal: (repositories, operation, request, fence) => this.inspectJournal(repositories, operation, request, fence),
      recordJournal: (repositories, command, result) => this.recordJournal(repositories, command, result),
      replayRun: result => this.replayRun(result),
      transitionRun: (repositories, request) => repositories.runs.transition(request),
      enqueue: (repositories, run) => repositories.runs.enqueue(run),
      terminalizeFailure: (descriptor, request) => this.dependencies.database.runLifecycle.terminalizeFailure(descriptor, request),
      terminalizeSuccess: (request, authorization) => this.dependencies.database.runLifecycle.terminalizeSuccess(request, authorization),
      pause: request => this.pause(request),
    }, {
      remove: (repositories, request) => repositories.runs.delete(request),
      purge: (repositories, id, now) => repositories.diagnosticBundles.purge(id, now),
    }, dependencies, hooks);
  }

  claimNext(input: unknown, admit?: (run: RunRecord) => void): RunMutationOutcome {
    if (z.record(z.string(), z.unknown()).parse(input).runtimeConfig === undefined) return refused({ reason: "runtime-stale" });
    const request = CanonicalClaimNextRequestSchema.parse(input);
    const { workflow, workerId, runtimeConfig } = request;
    return this.dependencies.database.withAuthorityTransaction((repositories): RunMutationOutcome => {
      const journal = this.inspectJournal(repositories, "claim-next", request, { kind: "none" });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (!this.runtimeMatches(runtimeConfig)) return refused({ reason: "runtime-stale" });
      const slot = repositories.workerSlots.get(workerId);
      if (slot === undefined || slot.retiredAt !== null || slot.workflow !== workflow || slot.paused) return refused({ reason: "none-eligible" });
      if (journal.state === "replay") return this.#replayClaim(journal, workerId);
      const held = repositories.runs.listByWorker(workerId).find((run) => runClaim(run) !== undefined);
      if (held !== undefined) return refused({ reason: "worker-busy", runId: held.envelope.runId });
      const claim = { workflow, workerId, runtimeConfig, configFingerprint: runtimeConfig.configFingerprint, now: this.dependencies.clock.now().toISOString() };
      const restore = this.#heldRecheckRestore(repositories, claim.now);
      const outcome = claimSettlingCancellations(this, repositories, { now: claim.now, admit,
        restore: run => restoreHeldWriteRecheck(restore, run),
        claim: prepare => repositories.runs.claimEligible(claim, prepare, run => claimCandidateEligible(repositories, run, workflow, restore.resolveDescriptor)) });
      if (outcome.state === "refused") return outcome;
      if (outcome.state === "idle") return refused({ reason: "none-eligible" });
      if (outcome.state === "deferred") return refused({ reason: "none-eligible", notBefore: outcome.nextEligibleAt });
      this.recordJournal(repositories, journal.command, journalRun(outcome.run));
      return { state: "applied", run: outcome.run };
    });
  }

  #heldRecheckRestore(repositories: AuthorityRepositories, now: string) {
    return { repositories, resolveDescriptor: this.dependencies.resolveDescriptor, now, journal: {
      inspectJournal: this.inspectJournal.bind(this), recordJournal: this.recordJournal.bind(this),
      transitionRun: (store: AuthorityRepositories, request: unknown) => store.runs.transition(request),
    } };
  }
  static coldPreflightRecheckPort(service: RunRecordService) {
    const { database, clock } = service.dependencies;
    return Object.freeze({ restoreColdPreflightRechecks: (candidates: readonly RunRecord[], homeWorkflow: string) => database.withAuthorityTransaction(repositories =>
      restoreColdPreflightRechecks(service.#heldRecheckRestore(repositories, clock.now().toISOString()), candidates, homeWorkflow)) });
  }
  #replayClaim(journal: Extract<LifecycleJournalInspection, { state: "replay" }>, workerId: string) {
    const replayed = this.replayRun(journal.result);
    if (replayed.state !== "refused" && "run" in replayed && "workerId" in replayed.run.lifecycle
      && replayed.run.lifecycle.workerId !== workerId) return refused({ reason: "none-eligible" });
    return replayed;
  }

  transition(input: unknown): RunMutationOutcome | RunExistence {
    const request = CanonicalTransitionRequestSchema.parse(input);
    return this.dependencies.database.withAuthorityTransaction((repositories) => {
      const journal = this.inspectJournal(repositories, "transition", request, {
        kind: "version",
        expectedVersion: request.expectedVersion,
      });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayRun(journal.result);
      const current = this.read(request.runId);
      if (current.state !== "present") return current;
      if (current.run.version !== request.expectedVersion) {
        return refused({ reason: "conflict", currentVersion: current.run.version });
      }
      return this.#applyTransition({ repositories, current, journal }, request);
    });
  }

  #applyTransition(context: Context, request: Transition): RunMutationOutcome {
    const { repositories, current, journal } = context;
    if ("ocrReviewRevision" in request) {
      const authorizeRevision = () => {
        const source = repositories.commands.get(request.sourceCommandId);
        const revision = repositories.ocrReviews.latest(request.runId);
        if (source?.family !== "ocr-review" || source.requestedBy !== "local-operator" || source.source !== "dashboard"
          || source.target.runId !== request.runId || request.commandId !== lifecycleCommandId("operator-ocr-review", source.commandId)
          || source.target.expectedRevision + 1 !== request.ocrReviewRevision || revision?.revision !== request.ocrReviewRevision
          || revision.origin.kind !== "command" || revision.origin.commandId !== source.commandId
          || current.run.envelope.workflow !== "ocr") throw new OcrReviewRefusedError();
        assertCanonicalRunCommandScope(repositories, source);
      };
      authorizeRevision();
      if (runClaim(current.run) !== undefined || current.run.lifecycle.state === "parked-write"
        || current.run.lifecycle.state === "queued" && current.run.delegationRefresh !== undefined
          && repositories.gateResults.get(`${request.runId}:approve-records`) === undefined
        || current.run.lifecycle.state === "terminal" && ["cancelled", "discarded", "superseded"].includes(current.run.lifecycle.outcome)) return refused({ reason: "invalid-state" });
      const result = repositories.runs.advanceRevision({ runId: request.runId, expectedVersion: request.expectedVersion,
        now: this.dependencies.clock.now().toISOString() });
      if (result.state === "conflict") return refused({ reason: "conflict", currentVersion: result.currentVersion });
      this.recordJournal(repositories, journal.command, journalRun(result.run), current.run.lifecycle);
      return { state: "applied" as const, run: result.run };
    }
    if (!("lifecycle" in request)) return this.#updatePresentation(context, request);
    return this.#changeState(context, request);
  }

  #updatePresentation({ repositories, current, journal }: Context, request: Exclude<Transition, StateChange | { ocrReviewRevision: unknown }>): RunMutationOutcome {
    if (runClaim(current.run) !== undefined) return refused({ reason: "owned-by-worker" });
    if (current.run.lifecycle.state === "queued" && hasPendingParkedWriteRecheck(repositories.writeIntents.listByRun(request.runId))) {
      return refused({ reason: "policy-refused", message: "Run next and name changes are unavailable while a parked-write check is queued." });
    }
    if (current.run.lifecycle.state === "terminal" && !("displayName" in request)) {
      return refused({ reason: "illegal-transition", from: "terminal", to: "terminal", message: TERMINAL_SELF_EDGE_REFUSAL });
    }
    const now = this.dependencies.clock.now().toISOString();
    if ("priority" in request && current.run.lifecycle.state !== "queued") return refused({ reason: "invalid-state" });
    if ("priority" in request && current.run.envelope.priority === "interactive") {
      return { state: "applied-already" as const, run: current.run };
    }
    const result = "displayName" in request
      ? repositories.runs.updatePresentation({ runId: request.runId, expectedVersion: request.expectedVersion,
        displayName: request.displayName, now })
      : repositories.runs.bumpPriority({ runId: request.runId, expectedVersion: request.expectedVersion, now });
    if (result.state === "conflict") return refused({ reason: "conflict", currentVersion: result.currentVersion });
    this.recordJournal(repositories, journal.command, journalRun(result.run), current.run.lifecycle);
    return { state: "applied" as const, run: result.run };
  }

  #changeState(context: Context, request: StateChange): RunMutationOutcome {
    const { repositories, current, journal } = context;
    const cancellationSource = cancellationOrigin(repositories, request, current.run);
    if (cancellationSource !== undefined && current.run.lifecycle.state === "queued"
      && repositories.delegationManifests.listByParentRun(request.runId).length > 0) {
      repositories.dependencies.reconcile(request.runId, this.dependencies.clock.now().toISOString());
      if (repositories.dependencies.readiness(request.runId, "cancel").state !== "ready") {
        const requested = repositories.runs.requestCancellation({ runId: request.runId, expectedVersion: request.expectedVersion,
          now: this.dependencies.clock.now().toISOString(), cancellationSource });
        if (requested.state !== "applied") throw new Error("cancel request lost its transaction-local version fence");
        this.recordJournal(repositories, journal.command, journalRun(requested.run), current.run.lifecycle);
        return { state: "applied" as const, run: requested.run };
      }
    }
    const pending = this.#cancelTree(context, request);
    if (pending !== undefined) return pending;
    if (runClaim(current.run) !== undefined) {
      if (request.lifecycle.state !== "terminal" || request.lifecycle.outcome !== "cancelled") {
        return refused({ reason: "owned-by-worker" });
      }
      if (current.run.cancelRequested === true) return { state: "applied-already" as const, run: current.run };
      const requested = repositories.runs.requestCancellation({ runId: request.runId,
        expectedVersion: request.expectedVersion, now: this.dependencies.clock.now().toISOString(),
        ...(request.lifecycle.errorSummary !== undefined && { errorSummary: request.lifecycle.errorSummary }) });
      if (requested.state !== "applied") throw new Error("cancel request lost its transaction-local version fence");
      this.recordJournal(repositories, journal.command, journalRun(requested.run), current.run.lifecycle);
      return { state: "applied" as const, run: requested.run };
    }
    return this.#settleTransition(context, request);
  }

  #cancelTree({ repositories, current, journal }: Context, request: StateChange) {
    if (request.lifecycle.state === "terminal"
      && request.lifecycle.outcome === "cancelled"
      && current.run.envelope.parent === undefined
      && current.run.envelope.shape === "operation") {
      const members = cascadeMembers(repositories, current.run);
      const summary = request.lifecycle.errorSummary === undefined ? {} : { errorSummary: request.lifecycle.errorSummary };
      const endedAt = request.lifecycle.endedAt;
      const cancelMember = (member: RunRecord) => {
        if (member.lifecycle.state === "terminal") return;
        const claim = runClaim(member);
        if (claim !== undefined && member.cancelRequested === true) return;
        if (claim !== undefined) {
          const requested = repositories.runs.requestCancellation({ runId: member.envelope.runId,
            expectedVersion: member.version, now: this.dependencies.clock.now().toISOString(), ...summary });
          if (requested.state !== "applied") throw new Error(`cancel tree lost member version fence for ${member.envelope.runId}`);
          return;
        }
        const cancelled = this.transition({
          commandId: lifecycleCommandId("cascade-cancel-event", { commandId: journal.command.commandId, runId: member.envelope.runId }),
          runId: member.envelope.runId,
          expectedVersion: member.version,
          lifecycle: {
            state: "terminal",
            outcome: "cancelled",
            endedAt,
            ...summary,
          },
        });
        if (cancelled.state !== "applied") {
          throw new Error(`cancel tree lost member version fence for ${member.envelope.runId}`);
        }
      };
      for (const member of members) cancelMember(member);
      return this.#pendingCancellation({ repositories, current, journal }, members, summary);
    }
  }

  #pendingCancellation({ repositories, current, journal }: Context, members: RunRecord[],
    summary: { errorSummary?: string }) {
    const stillActive = members
      .map((member) => repositories.runs.get(member.envelope.runId))
      .find((member) => member !== undefined && member.lifecycle.state !== "terminal");
    if (stillActive !== undefined) {
      let anchor = current.run;
      if (runClaim(anchor) !== undefined && anchor.cancelRequested !== true) {
        const requested = repositories.runs.requestCancellation({ runId: anchor.envelope.runId,
          expectedVersion: anchor.version, now: this.dependencies.clock.now().toISOString(), ...summary });
        if (requested.state !== "applied") throw new Error("cancel tree lost anchor version fence");
        anchor = requested.run;
      }
      this.recordJournal(repositories, journal.command, journalRun(anchor), current.run.lifecycle);
      return { state: "applied" as const, run: anchor };
    }
  }

  #settleTransition({ repositories, current, journal }: Context, request: StateChange): RunMutationOutcome {
    const isWriteResolution = "writeResolution" in request;
    if (isWriteResolution && current.run.lifecycle.state !== "parked-write") {
      return refused({ reason: "illegal-transition", from: current.run.lifecycle.state,
        to: request.lifecycle.state, message: "only a parked-write run has a write to resolve" });
    }
    if (isWriteResolution && current.run.lifecycle.state === "parked-write") {
      verifyResolution(repositories, request, current.run.lifecycle, id => repositories.commandAudits.get(id));
    }
    const refusal = transitionRefusal(request, current.run);
    if (refusal !== undefined) return refusal;
    if (request.lifecycle.state === "terminal") {
      const dependencyRefusal = terminalDependencyRefusal(repositories, request.runId, request.lifecycle.outcome === "cancelled" ? "cancel" : "join", this.dependencies.clock.now().toISOString());
      if (dependencyRefusal !== undefined) return refused(dependencyRefusal);
    }
    const now = this.dependencies.clock.now().toISOString();
    const result = isWriteResolution
      ? repositories.runs.resume({
          runId: request.runId,
          expectedVersion: request.expectedVersion,
          startAt: request.startAt,
          now,
        })
      : current.run.lifecycle.state === "parked-gate" && request.lifecycle.state === "queued"
      ? repositories.runs.resume({
          runId: request.runId,
          expectedVersion: request.expectedVersion,
          startAt: current.run.lifecycle.resumeAt,
          now,
        })
      : repositories.runs.transition({
          runId: request.runId,
          expectedVersion: request.expectedVersion,
          lifecycle: request.lifecycle,
          now,
        });
    if (result.state === "conflict") return refused({ reason: "conflict", currentVersion: result.currentVersion });
    this.recordJournal(repositories, journal.command, journalRun(result.run), current.run.lifecycle);
    return { state: "applied" as const, run: result.run };
  }

  renewClaim(input: unknown): RunMutationOutcome {
    const request = CanonicalRenewClaimRequestSchema.parse(input);
    return this.dependencies.database.withAuthorityTransaction((repositories): RunMutationOutcome => {
      const journal = this.inspectJournal(repositories, "renew-claim", request, {
        kind: "claim",
        workerId: request.claim.workerId,
        claimGeneration: request.claim.claimGeneration,
      });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayRun(journal.result);
      const current = this.read(request.runId);
      if (current.state !== "present") return refused({ reason: "lost" });
      try { this.assertCurrentExecution({ runId: request.runId, claim: request.claim }); }
      catch (error) {
        if (error instanceof RunLifecycleRefusedError && error.outcome.state === "refused" && error.outcome.refusal.reason === "lost") return error.outcome;
        throw error;
      }
      const outcome = repositories.runs.renewClaim({ runId: request.runId, claim: request.claim,
        now: this.dependencies.clock.now().toISOString() });
      if (outcome.state === "lost") return refused({ reason: "lost" });
      this.recordJournal(repositories, journal.command, journalRun(outcome.run));
      return { state: "applied", run: outcome.run };
    });
  }
}
export const coldPreflightRecheckPort = RunRecordService.coldPreflightRecheckPort.bind(RunRecordService);

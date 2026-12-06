import { ReadApprovedOcrRecord } from "../../../models/processing/ocr/read-approved-record.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RunClaimToken } from "../../../models/run/worker.js";
import { z } from "zod";
import { RunHistoryCommandSchema, type ClearRunHistoryResult } from "../../../models/dashboard/run-history.js";
import {
RunExistenceSchema,
type RunExistence,
type RunRecordRefusal,
} from "../../../models/config/authority.js";
import type { RuntimeConfigClaimToken } from "../../../models/config/runtime-generation.js";
import type { DeletedRunRecord } from "../../../models/run/deleted-run.js";
import { runClaim,RunRecordSchema,runTransitionViolation,type RunRecord } from "../../../models/run/record.js";
import { interruptTransition, pendingInterruptOf } from "../../../rules/runs/run-interrupt.js";
import { WorkerControlRefusal } from "../../../models/run/worker-control.js";
import { CanonicalCrashRecoveryRequestSchema } from "../../../models/run/worker.js";
import type { DelegationPlan } from "../../../models/workflow/delegation.js";
import type { AnyWorkflowRef } from "../../../models/workflow/graph.js";
import { retainedRunProtectedBindings,valueFreeProtectedData } from "../../../models/write-safety/protected-input.js";
import {
RunLifecycleCommandAuditRecordSchema,
RunLifecycleCommandFenceSchema,
RunLifecycleCommandRecordSchema,
type RunLifecycleCommandOperationSchema,
} from "../../../rules/commands/commands.js";
import { deriveItemId,deriveTraceId,lifecycleCommandId,type IdFactory } from "../../../rules/identity/identifiers.js";
import {
CommandIdSchema,
FingerprintSchema,
NodeIdSchema,
RunIdSchema,
} from "../../../rules/identity/ids.js";
import type { Clock } from "../../../rules/time/clock.js";
import { localDatePart } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { createNoteTimelineWriter } from "../../storage/events/note-timeline-writer.js";
import { taskSpanPath } from "../../logs/span-emitter.js";
import { authenticateParkedWriteRecheck,authenticateParkedWriteResolution } from "../../../rules/write-safety/parked-resolution.js";
import { authorizeWorkflowDelegationRefresh, workflowDelegationAccounting, descriptorRuntimeNodes,workflowPlanning,type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import type { ChildRunBatchContext } from "../../runtime/execution/run-execution-contract.js";
import { RuntimeLifetimeLock } from "../../storage/admission/lifetime-lock.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { assertCanonicalRunCommandScope } from "../../storage/sqlite/command-record-row.js";
import { authenticateCancellationSource,authenticateDelegationResume,captureDelegationResume,assertDelegationRetryUnwritten } from "../../storage/sqlite/delegation-authority.js";
import { DelegationRetryRequestSchema } from "../../storage/sqlite/delegation-contracts.js";
import { RunDeletionRefusedError } from "../../storage/sqlite/native-run-deletion.js";
import { continuationDelegationGroups } from "../../storage/sqlite/run-continuation-delegation.js";
import { captureRunContinuation,RunContinuationRefusedError,validateRunContinuation,continuationEvidenceDigest } from "../../storage/sqlite/run-continuation.js";
import {
ApplicationAdmissionRefusedError,
CanonicalAcknowledgePauseRequestSchema,
CanonicalClaimNextRequestSchema,
CanonicalCreateRunRequestSchema,
CanonicalDeleteRequestSchema,
type CanonicalFailureTerminalizeRequestSchema,
CanonicalListRunsRequestSchema,
CanonicalPauseRequestSchema,
CanonicalPurgeRequestSchema,
CanonicalRenewClaimRequestSchema,
type CanonicalSuccessTerminalizeRequestSchema,
CanonicalTransitionRequestSchema,
CanonicalWorkerTransitionRequestSchema,
CanonicalWriteResolutionTransitionRequestSchema,
} from "../../storage/sqlite/run-store-contracts.js";
import { runSettingsAvailable,selectNewRunIdentity,selectRunRuntime } from "../settings/run-settings.js";
import { protectedSubjectDisplay } from "../start/protected-input.js";
import { authenticateWorkbookReferenceExecution } from "../workbooks.js";
import { admitDelegation } from "./delegation-admission.js";
import { delegatedCandidateEligible,runRuntimeMatches } from "./run-claim-admission.js";
import { journalRun, refused, requireLifecycleApplied, RunLifecycleRefusedError } from "./run-lifecycle-outcome.js";
import { approvalBuildId, parentRefreshAuthorization, recordAdmission, recover as recoverRun, requeue as requeueRun, retry as retryRun } from "./run-recovery.js";
import { cancelClaim, terminalDependencyRefusal, terminalize as terminalizeRun } from "./run-terminalization.js";
import { settleQueuedCancellation } from "./queued-cancellation.js";
const TERMINAL_SELF_EDGE_REFUSAL = "terminal has no self-edge; a settled outcome is settled";

/** Identity and counters are minted inside the service's create transaction. */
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

/** Worker capability never includes command-family transition. */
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

/** The storage owner check's refusal as the typed lost refusal; storage still sees its own refusal as the cause. */
export function ownerLostRefusal(error: unknown): unknown {
  return error instanceof WorkerControlRefusal && error.message === "worker-execution-lost"
    ? new RunLifecycleRefusedError(refused({ reason: "lost" }), { cause: error }) : error;
}

export function isOwnerLost(error: unknown): error is RunLifecycleRefusedError {
  return error instanceof RunLifecycleRefusedError && error.outcome.state === "refused" && error.outcome.refusal.reason === "lost";
}

/** After the owner check reports loss, the operation does nothing but cleanup: the same refusal goes on unchanged. */
export function rethrowIfOwnerLost(error: unknown): void {
  if (isOwnerLost(error)) throw error;
}

export type RunRecoveryOutcome = RunMutationOutcome | RunExistence | Readonly<{
  state: "recovery-required"; run: RunRecord; writeIntentId: string; intentGeneration: number;
  parked: boolean; message: string;
}>;

type LifecycleOperation = z.infer<typeof RunLifecycleCommandOperationSchema>;
type LifecycleFence = z.input<typeof RunLifecycleCommandFenceSchema>;
type LifecycleJournalInspection =
  | Readonly<{ state: "new"; command: z.infer<typeof RunLifecycleCommandRecordSchema> }>
  | Readonly<{ state: "divergent" }>
  | Readonly<{
      state: "replay";
      command: z.infer<typeof RunLifecycleCommandRecordSchema>;
      result: z.infer<typeof RunLifecycleCommandAuditRecordSchema>["result"];
    }>;

export interface RunQueuedPublication { readonly title: string; readonly subtitle?: string; readonly actorId: string; }

export type RunRecordServiceDependencies = Readonly<{
  database: AuthorityDatabase;
  clock: Clock;
  ids: IdFactory;
  lifecycleEventProcessId?: number;
  /** Composition supplies the shared runQueuedSpanEvent builder and emitter. */
  publishQueued: (run: RunRecord, publication?: RunQueuedPublication) => void;
  /** Synchronous readiness assertion; runs after replay, before enqueue. */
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
    ReturnType<AuthorityDatabase["terminalizeFailure"]>;
  terminalizeSuccess(request: z.infer<typeof CanonicalSuccessTerminalizeRequestSchema>["terminal"], factoryAuthorization?: object):
    ReturnType<AuthorityDatabase["terminalizeSuccess"]>;
  pause(request: z.input<typeof CanonicalPauseRequestSchema>): RunMutationOutcome | RunExistence;
}

export class RunRecordService {
  readonly #operationPort: RunRecordOperationPort = {
    ownerLostRefusal,
    read: runId => this.read(runId),
    inspectJournal: (repositories, operation, request, fence) => this.inspectJournal(repositories, operation, request, fence),
    recordJournal: (repositories, command, result) => this.recordJournal(repositories, command, result),
    replayRun: result => this.replayRun(result),
    transitionRun: (repositories, request) => repositories.runs.transition(request),
    enqueue: (repositories, run) => repositories.runs.enqueue(run),
    terminalizeFailure: (descriptor, request) => this.dependencies.database.terminalizeFailure(descriptor, request),
    terminalizeSuccess: (request, authorization) => this.dependencies.database.terminalizeSuccess(request, authorization),
    pause: request => this.pause(request),
  };

  constructor(
    private readonly dependencies: RunRecordServiceDependencies,
    private readonly hooks?: Readonly<{ afterCreateReservation?: () => void }>,
  ) {}

  read(input: string): RunExistence {
    const runId = RunIdSchema.parse(input);
    return this.dependencies.database.withAuthorityReadSnapshot(() => {
      const { runs, deletedRuns } = this.dependencies.database.authority;
      const tombstone = deletedRuns.get(runId);
      const run = runs.get(runId);
      if (tombstone !== undefined && run !== undefined) throw new Error(`run ${runId} has both lifecycle authority and a tombstone`);
      if (tombstone !== undefined) return RunExistenceSchema.parse({ state: "deleted", tombstone });
      if (run === undefined) return RunExistenceSchema.parse({ state: "absent", runId });
      return RunExistenceSchema.parse({ state: "present", run, disposition: "live" });
    });
  }

  /** Selected roots and direct children remain in one authority read transaction. */
  withRunTreeSnapshot<Result>(runIds: readonly string[], read: (runs: readonly RunRecord[]) => Result): Result {
    return this.dependencies.database.withAuthorityReadSnapshot(() => {
      const selected = new Map<string, RunRecord>();
      for (const input of new Set(runIds)) {
        const root = this.read(input);
        if (root.state !== "present" || root.disposition !== "live") throw new Error(`run ${input} has no live canonical row: run-tree-source-unavailable`);
        selected.set(root.run.envelope.runId, root.run);
        for (const child of this.dependencies.database.authority.runs.listChildren(root.run.envelope.runId)) {
          const current = this.read(child.envelope.runId);
          if (current.state !== "present" || current.disposition !== "live") throw new Error("run-tree-child-unavailable");
          selected.set(current.run.envelope.runId, current.run);
        }
      }
      return read([...selected.values()]);
    });
  }

  list(input: z.input<typeof CanonicalListRunsRequestSchema>) {
    const request = CanonicalListRunsRequestSchema.parse(input);
    return this.dependencies.database.withAuthorityReadSnapshot(() => {
      const database = this.dependencies.database;
      const generation = database.getMeta().authorityGeneration;
      const cursor = request.cursor;
      if (cursor !== undefined && (cursor.generation !== generation
        || cursor.workflow !== request.workflow || cursor.disposition !== request.disposition)) {
        return { state: "refused" as const, refusal: { reason: "cursor-stale" as const } };
      }
      const offset = cursor === undefined ? 0 : cursor.offset;
      const rows = database.authority.runs.listPage({ offset, limit: request.limit + 1,
        ...(request.workflow === undefined ? {} : { workflow: request.workflow }) });
      const page = rows.slice(0, request.limit);
      return {
        state: "listed" as const,
        rows: page,
        ...(rows.length <= request.limit ? {} : {
          cursor: { generation, offset: offset + page.length, disposition: request.disposition,
            ...(request.workflow === undefined ? {} : { workflow: request.workflow }) },
        }),
      };
    });
  }

  create(input: CreateRunRequest, publication?: RunQueuedPublication): RunMutationOutcome {
    const request = CreateRunRequestSchema.parse(input);
    return this.dependencies.database.withAuthorityTransaction(repositories => {
      const journal = this.inspectJournal(repositories, "create", request, { kind: "none" });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayRun(journal.result);
      if (request.parent !== undefined) {
        const parent = this.read(request.parent.runId);
        if (parent.state !== "present" || parent.run.envelope.workflow !== request.workflow) return refused({ reason: "parent-missing" });
      }
      return this.createCanonical(request, publication);
    });
  }

  assertCurrentExecution(input: unknown): void {
    try { this.dependencies.database.assertCurrentExecution(input); }
    catch (error) { throw ownerLostRefusal(error); }
  }

  delegationRetryExecution(input: Readonly<{ runId: string; claim: RunClaimToken }>) {
    return this.dependencies.database.withAuthorityTransaction(repositories => {
      this.assertCurrentExecution(input);
      const run = repositories.runs.get(input.runId);
      if (run === undefined) throw new RunContinuationRefusedError("run-continuation-authority-unavailable");
      if (run.envelope.parent === undefined || run.envelope.retryOf === undefined || run.envelope.continuation === undefined) return;
      validateRunContinuation(repositories, run.envelope);
      const parent = repositories.runs.get(run.envelope.parent.runId);
      if (parent === undefined) throw new RunContinuationRefusedError("run-continuation-delegation-owner-mismatch");
      const authorization = parentRefreshAuthorization(this.dependencies, repositories, run);
      const plan = authorization === undefined ? undefined : workflowDelegationAccounting(authorization, parent);
      if (plan === undefined) return;
      const approved = descriptorRuntimeNodes(plan.target).filter(node => node.kind === "task" && node.uses.id === ReadApprovedOcrRecord.id);
      if (approved.length === 0) return;
      const node = approved[0];
      if (approved.length !== 1 || node?.kind !== "task") throw new RunContinuationRefusedError("delegation-accounting-scope-unavailable");
      const selected = repositories.dependencies.groups(parent.envelope.runId).flatMap(({ group }) =>
        group.children.filter(member => member.child.envelope.runId === run.envelope.runId).map(member => ({ group, member })));
      const bound = selected[0];
      if (selected.length !== 1 || bound === undefined || bound.member.attempt !== "retry"
        || bound.member.history.at(-2) !== run.envelope.retryOf || bound.group.invocation.nodeId !== plan.joinNodeId
        || plan.target.id !== run.envelope.workflow || plan.target.version !== run.envelope.descriptorVersion
        || plan.target.contractFingerprint !== run.envelope.contractFingerprint)
        throw new RunContinuationRefusedError("run-continuation-delegation-owner-mismatch");
      const command = repositories.lifecycleJournal.getCommand(lifecycleCommandId("delegation-retry", {
        dependencyId: bound.member.dependency.dependencyId, previousRunId: run.envelope.retryOf }));
      if (command === undefined || !("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== "delegation-retry")
        throw new RunContinuationRefusedError("run-continuation-delegation-owner-mismatch");
      const retry = DelegationRetryRequestSchema.parse(command.request), source = repositories.commands.get(retry.sourceCommandId);
      if (retry.continuationOwner !== undefined || source?.family !== "run" || source.type !== "retry") return;
      const reference = run.envelope.continuation.checkpoints.find(row => row.nodeId === node.id);
      if (reference === undefined) return;
      const retained = repositories.runCheckpoints.get(run.envelope.workflow, run.envelope.itemId,
        node.id, reference.attempt, reference.claimGeneration);
      if (retained === undefined || retained.runId !== reference.runId || continuationEvidenceDigest(retained) !== reference.digest)
        throw new RunContinuationRefusedError("delegation-accounting-upstream-checkpoint-unavailable");
      if (repositories.runCheckpoints.listByAttempt(run.envelope.workflow, run.envelope.itemId, node.id, run.envelope.attempt)
        .some(record => record.runId === run.envelope.runId)) return;
      const previous = repositories.runs.get(run.envelope.retryOf);
      if (previous === undefined) throw new RunContinuationRefusedError("run-continuation-delegation-owner-mismatch");
      assertDelegationRetryUnwritten(repositories, previous, plan.target);
      return Object.freeze({ nodeId: node.id, assertRetained: (output: RunCheckpointRecord["output"]) => {
        this.assertCurrentExecution(input);
        if (canonicalJsonStringify(output) !== canonicalJsonStringify(retained.output))
          throw new RunContinuationRefusedError("delegation-accounting-upstream-checkpoint-changed");
      } });
    });
  }

  admitDelegation(context: ChildRunBatchContext, plans: readonly DelegationPlan<AnyWorkflowRef>[]) {
    return this.dependencies.database.withAuthorityTransaction(() => {
      this.assertCurrentExecution({ runId: context.run.envelope.runId, claim: context.claim });
      return admitDelegation(this.dependencies, context, plans, {
      create: (request, publication) => requireLifecycleApplied(this.createCanonical(request, publication, "retained")),
      inspectJournal: (repositories, operation, request, fence) => this.inspectJournal(repositories, operation, request, fence),
      recordJournal: (repositories, command, result) => this.recordJournal(repositories, command, result),
      release: request => this.requeue(request),
      });
    });
  }

  private createCanonical(input: CreateRunRequest, publication?: RunQueuedPublication, configSelection: "active" | "retained" = "active"): RunMutationOutcome {
    const request = CreateRunRequestSchema.parse(input);
    const outcome = this.dependencies.database.withAuthorityTransaction((repositories): RunMutationOutcome => {
      const journal = this.inspectJournal(repositories, "create", request, { kind: "none" });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayRun(journal.result);
      if (repositories.runs.admission().state !== "open") return refused({ reason: "policy-refused" });
      if (!this.runtimeMatches(request.runtimeConfig)) return refused({ reason: "runtime-stale" });
      if (!runSettingsAvailable(repositories, request)) return refused({ reason: "runtime-stale" });
      const runId = RunIdSchema.parse(this.dependencies.ids.uuid());
      if (repositories.deletedRuns.get(runId) !== undefined) return refused({ reason: "tombstoned" });
      if (repositories.runs.get(runId) !== undefined) return refused({ reason: "identity-conflict", field: "runId" });
      const itemId = deriveItemId(request.workflow, request.matchKey);
      let buildId = approvalBuildId(repositories, request.parent);
      if (request.retryOf !== undefined) {
        const source = this.read(request.retryOf);
        if (source.state !== "present" || source.run.envelope.workflow !== request.workflow
          || source.run.envelope.itemId !== itemId) return refused({ reason: "retry-of-missing" });
        if (request.continuation !== undefined && request.sourceBound?.source.runId === request.retryOf) {
          if (source.disposition !== "live" || source.run.version !== request.sourceBound.source.expectedVersion) return refused({ reason: "invalid-state" });
          buildId = source.run.envelope.buildId;
        }
      }
      if (request.sessionId !== undefined) {
        const session = repositories.runSessions.get(request.sessionId);
        if (session === undefined || session.workflow !== request.workflow) {
          return refused({ reason: "identity-conflict", field: "sessionId" });
        }
      }
      const now = this.dependencies.clock.now().toISOString();
      const { commandId, code, matchKey, runtimeConfig, input: storedInput, sessionId, appVersion, ...envelope } = request;
      // These inputs govern admission/minting and are never copied into the envelope.
      void commandId; void matchKey; void runtimeConfig;
      const run = RunRecordSchema.parse({
        envelope: {
          ...(configSelection === "retained" ? envelope : selectNewRunIdentity(repositories, envelope)),
          runId, itemId, traceId: deriveTraceId(code, runId, this.dependencies.clock),
          buildId,
          attempt: repositories.runs.nextItemAttempt({ workflow: request.workflow, itemId }),
          enqueuedAt: now,
        },
        input: storedInput, lifecycle: { state: "queued" }, claimGeneration: 0,
        runNumber: repositories.runs.nextWorkflowRunNumber(request.workflow),
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(appVersion === undefined ? {} : { appVersion }),
        version: 1, createdAt: now, updatedAt: now,
      });
      this.hooks?.afterCreateReservation?.();
      this.dependencies.admitQueuedRun?.(run);
      repositories.runs.enqueue(run);
      recordAdmission(repositories, run, publication);
      this.recordJournal(repositories, journal.command, journalRun(run));
      this.dependencies.publishQueued(run, publication);
      return { state: "applied", run };
    });
    return outcome;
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
      if (journal.state === "replay") {
        const replayed = this.replayRun(journal.result);
        if (replayed.state !== "refused" && "run" in replayed && "workerId" in replayed.run.lifecycle
          && replayed.run.lifecycle.workerId !== workerId) return refused({ reason: "none-eligible" });
        return replayed;
      }
      const held = repositories.runs.listByWorker(workerId).find((run) => runClaim(run) !== undefined);
      if (held !== undefined) return refused({ reason: "worker-busy", runId: held.envelope.runId });
      const claim = { workflow, workerId, runtimeConfig, configFingerprint: runtimeConfig.configFingerprint, now: this.dependencies.clock.now().toISOString() };
      const prepare = (run: RunRecord): void => run.cancelRequested === true
        ? settleQueuedCancellation(this, repositories, run, claim.now) : admit?.(run);
      const outcome = repositories.runs.claimEligible(claim, prepare,
        run => delegatedCandidateEligible(repositories, run, workflow, this.dependencies.resolveDescriptor));
      if (outcome.state === "refused") return outcome;
      if (outcome.state === "idle") return refused({ reason: "none-eligible" });
      if (outcome.state === "deferred") return refused({ reason: "none-eligible", notBefore: outcome.nextEligibleAt });
      this.recordJournal(repositories, journal.command, journalRun(outcome.run));
      return { state: "applied", run: outcome.run };
    });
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
      if ("ocrReviewRevision" in request) {
        const source = repositories.commands.get(request.sourceCommandId);
        const revision = repositories.ocrReviews.latest(request.runId);
        if (source?.family !== "ocr-review" || source.requestedBy !== "local-operator" || source.source !== "dashboard"
          || source.target.runId !== request.runId || request.commandId !== lifecycleCommandId("operator-ocr-review", source.commandId)
          || source.target.expectedRevision + 1 !== request.ocrReviewRevision || revision?.revision !== request.ocrReviewRevision
          || revision.origin.kind !== "command" || revision.origin.commandId !== source.commandId
          || current.run.envelope.workflow !== "ocr") throw new OcrReviewRefusedError();
        assertCanonicalRunCommandScope(repositories, source);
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
      const cancellationSource = "cancellationSource" in request ? request.cancellationSource : undefined;
      if (cancellationSource !== undefined) {
        if (!("lifecycle" in request) || request.lifecycle.state !== "terminal" || request.lifecycle.outcome !== "cancelled"
          || request.commandId !== lifecycleCommandId("operator-cancel", { commandId: cancellationSource.commandId, runId: request.runId })) throw new Error("delegation-cancellation-request-mismatch");
        const source = authenticateCancellationSource(repositories, current.run, cancellationSource);
        if (source.family === "run" && current.run.envelope.runId === cancellationSource.rootRunId && source.target.expectedVersion !== request.expectedVersion) throw new Error("delegation-cancellation-version-mismatch");
      }
      if (cancellationSource !== undefined && "lifecycle" in request && current.run.lifecycle.state === "queued"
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
      if ("lifecycle" in request
        && request.lifecycle.state === "terminal"
        && request.lifecycle.outcome === "cancelled"
        && current.run.envelope.parent === undefined
        && current.run.envelope.shape === "operation") {
        const members: RunRecord[] = [];
        const summary = request.lifecycle.errorSummary === undefined ? {} : { errorSummary: request.lifecycle.errorSummary };
        const collect = (runId: string): void => {
          for (const child of repositories.runs.listChildren(runId)) {
            const edge = repositories.dependencies.lifecycleEdgeForChild(runId, child.envelope.runId);
            if (edge?.policy.cascadeCancel === "independent") continue;
            collect(child.envelope.runId);
            members.push(child);
          }
        };
        collect(current.run.envelope.runId);
        for (const member of members) {
          if (member.lifecycle.state === "terminal") continue;
          const claim = runClaim(member);
          if (claim !== undefined) {
            if (member.cancelRequested !== true) {
              const requested = repositories.runs.requestCancellation({
                runId: member.envelope.runId,
                expectedVersion: member.version,
                now: this.dependencies.clock.now().toISOString(),
                ...summary,
              });
              if (requested.state !== "applied") {
                throw new Error(`cancel tree lost member version fence for ${member.envelope.runId}`);
              }
            }
            continue;
          }
          const cancelled = this.transition({
            commandId: lifecycleCommandId("cascade-cancel-event", { commandId: journal.command.commandId, runId: member.envelope.runId }),
            runId: member.envelope.runId,
            expectedVersion: member.version,
            lifecycle: {
              state: "terminal",
              outcome: "cancelled",
              endedAt: request.lifecycle.endedAt,
              ...summary,
            },
          });
          if (cancelled.state !== "applied") {
            throw new Error(`cancel tree lost member version fence for ${member.envelope.runId}`);
          }
        }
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
      if (!("lifecycle" in request)) {
        if (runClaim(current.run) !== undefined) return refused({ reason: "owned-by-worker" });
        // A rename is presentation only, so a settled run still takes one; a priority bump does not.
        if (current.run.lifecycle.state === "terminal" && !("displayName" in request)) {
          return refused({
            reason: "illegal-transition",
            from: current.run.lifecycle.state,
            to: current.run.lifecycle.state,
            message: TERMINAL_SELF_EDGE_REFUSAL,
          });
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
      const isWriteResolution = "writeResolution" in request;
      if (isWriteResolution && current.run.lifecycle.state !== "parked-write") {
        return refused({ reason: "illegal-transition", from: current.run.lifecycle.state,
          to: request.lifecycle.state, message: "only a parked-write run has a write to resolve" });
      }
      if (isWriteResolution && current.run.lifecycle.state === "parked-write") {
        const resolution = request.writeResolution;
        const identity = resolution.kind === "operator" ? resolution.binding : resolution;
        const intent = repositories.writeIntents.get(identity.writeIntentId);
        const attempt = repositories.writeAttempts.get(identity.writeAttemptId);
        if (intent === undefined || attempt === undefined || intent.status === "observed-present"
          || intent.runId !== request.runId || intent.generation !== identity.generation || intent.currentAttemptId !== identity.writeAttemptId
          || intent.bindingProofDigest !== identity.bindingProofDigest || current.run.lifecycle.writeIntentId !== intent.writeIntentId
          || current.run.lifecycle.intentGeneration !== intent.generation) throw new Error("write-resolution-continuation-settlement-mismatch");
        const auditId = resolution.kind === "operator" ? resolution.binding.auditId
          : resolution.kind === "recheck" && intent.status === "parked" ? intent.recheck?.auditId : undefined;
        const audit = auditId === undefined ? undefined : repositories.commandAudits.get(auditId);
        if (resolution.kind === "recheck") {
          if (intent.status !== "parked" || intent.recheck?.commandId !== resolution.commandId
            || intent.recheck.nodeId !== request.startAt || intent.recheck.expectedRunVersion !== request.expectedVersion
            || request.commandId !== lifecycleCommandId("write-recheck", resolution.commandId)) throw new Error("write-recheck-continuation-binding-mismatch");
          authenticateParkedWriteRecheck(intent, attempt, repositories.commands.get(resolution.commandId),
            audit);
        } else {
          if (intent.status !== "committed" && intent.status !== "retryable") throw new Error("write-resolution-continuation-settlement-mismatch");
          const decision = resolution.kind === "operator" ? resolution.binding.decision : resolution.decision;
          if (decision === "present" ? intent.status !== "committed" : intent.status !== "retryable") throw new Error("write-resolution-continuation-settlement-mismatch");
          if (resolution.kind === "operator") {
            authenticateParkedWriteResolution(intent, attempt, repositories.commands.get(resolution.binding.commandId),
              audit);
            if (resolution.binding.expectedRunVersion !== request.expectedVersion || resolution.binding.runId !== request.runId
              || canonicalJsonStringify(intent.resolution) !== canonicalJsonStringify(resolution.binding)) throw new Error("write-resolution-continuation-binding-mismatch");
          } else if (intent.resolution !== undefined || (intent.status === "committed" ? attempt.outcome.state !== "committed"
            : attempt.outcome.state !== "safe-to-retry" || intent.settlement.state === "operator-confirmed-absent")) throw new Error("write-resolution-continuation-recovery-proof-mismatch");
        }
      }
      if (!isWriteResolution && current.run.lifecycle.state === "parked-write"
        && request.lifecycle.state === "queued") {
        return refused({ reason: "illegal-transition", from: current.run.lifecycle.state,
          to: request.lifecycle.state, message: "write resolution requires its continuation node" });
      }
      if (!isWriteResolution && current.run.lifecycle.state === "parked-gate"
        && request.lifecycle.state === "queued"
        && (request.lifecycle.requeuedFrom !== undefined || request.lifecycle.notBefore !== undefined)) {
        return refused({ reason: "illegal-transition", from: current.run.lifecycle.state,
          to: request.lifecycle.state, message: "gate resolution cannot add queued metadata" });
      }
      const violation = current.run.lifecycle.state === "terminal"
        && canonicalJsonStringify(current.run.lifecycle) === canonicalJsonStringify(request.lifecycle)
        ? TERMINAL_SELF_EDGE_REFUSAL
        : runTransitionViolation(current.run.lifecycle, request.lifecycle);
      if (violation !== undefined || request.lifecycle.state === "claimed"
        || (request.lifecycle.state === "terminal" && (request.lifecycle.outcome === "done" || request.lifecycle.outcome === "failed"))) {
        return refused({ reason: "illegal-transition", from: current.run.lifecycle.state,
          to: request.lifecycle.state, message: violation === undefined ? "transition requires the worker door" : violation });
      }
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
    });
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
      // Resume before a requested pause takes effect withdraws it. The journal records that as a pause change, so the
      // Resume journal keeps the acknowledgement an accounting parent is bound to; a replay keeps its stored operation.
      const journaled = repositories.lifecycleJournal.getCommand(request.commandId);
      const withdrawn = operation === "resume" && (journaled === undefined
        ? source.state === "present" && pendingInterruptOf(source.run) === "pause-requested"
        : "kind" in journaled && journaled.kind === "run-lifecycle" && journaled.operation === "pause");
      const journal = this.inspectJournal(repositories, withdrawn ? "pause" : operation, request, { kind: "version", expectedVersion: request.expectedVersion });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayRun(journal.result);
      if (source.state !== "present") return source;
      const current = source.run;
      if (current.version !== request.expectedVersion) return refused({ reason: "conflict", currentVersion: current.version });
      const next = interruptTransition(current, { kind: operation });
      if (source.disposition !== "live" || next.state === "refused" && next.reason !== "not-paused") return refused({ reason: "invalid-state" });
      const admission = repositories.runs.admission();
      // A Resume during Pause all and quit ends that quit; any other hold keeps admission closed.
      if (operation === "resume" && admission.state !== "open" && admission.hold !== "quit") return refused({ reason: "policy-refused" });
      if (next.state === "refused") return refused({ reason: "invalid-state" });
      if (next.interrupt === pendingInterruptOf(current)) {
        this.recordJournal(repositories, journal.command, journalRun(current));
        return { state: "applied" as const, run: current };
      }
      // A withdrawn pause never took effect, so it leaves the envelope and any delegation acknowledgement as they are.
      const retryEvidence = operation === "resume" ? captureDelegationResume(repositories, request.runId) : [];
      if (retryEvidence === undefined) return refused({ reason: "policy-refused" });
      // Only a member-Retry hold still blocking the join outlives Resume; an acknowledged retry leaves nothing to hold.
      if (withdrawn && retryEvidence.length > 0 && repositories.dependencies.readiness(request.runId, "join").state === "blocked") return refused({ reason: "policy-refused" });
      const delegationResumed = withdrawn ? [] : retryEvidence;
      if (delegationResumed.length > 0 && !authenticateDelegationResume(repositories, request, delegationResumed)) return refused({ reason: "policy-refused" });
      const now = this.dependencies.clock.now().toISOString();
      const resumeDescriptor = operation === "resume" && delegationResumed.length > 0
        ? this.dependencies.resolveDescriptor?.(current.envelope.workflow) : undefined;
      if (operation === "resume" && delegationResumed.length > 0 && resumeDescriptor === undefined)
        throw new RunContinuationRefusedError("delegation-resume-definition-unavailable");
      const resumeAuthorization = resumeDescriptor === undefined ? undefined : authorizeWorkflowDelegationRefresh(resumeDescriptor, current);
      const accounting = resumeAuthorization === undefined ? undefined : workflowDelegationAccounting(resumeAuthorization, current);
      const accountingResume = accounting !== undefined && repositories.dependencies.groups(request.runId).some(({ group }) =>
        group.invocation.nodeId === accounting.joinNodeId && group.children.some(member => member.attempt === "retry"));
      if (operation === "resume" && admission.state !== "open") {
        const runtime = repositories.runtimeConfig.get();
        if (runtime === undefined) throw new ApplicationAdmissionRefusedError("application-runtime-unavailable");
        repositories.runs.releaseQuitAdmission({ commandId: lifecycleCommandId("quit-admission-release", request.commandId),
          runtimeGeneration: runtime.generation, releases: admission.commandId });
      }
      const result = repositories.runs.setPause({ runId: request.runId, expectedVersion: request.expectedVersion, now,
        ...(operation === "resume" && !accountingResume && !withdrawn ? { continuation: captureRunContinuation(repositories, current) } : {}),
        pause: next.interrupt === "paused" ? { state: "paused", requestedAt: now, pausedAt: now, commandId: request.commandId }
          : next.interrupt === "pause-requested" ? { state: "requested", requestedAt: now, commandId: request.commandId } : undefined },
        accountingResume ? resumeAuthorization : undefined);
      if (result.state === "conflict") return refused({ reason: "conflict", currentVersion: result.currentVersion });
      this.recordJournal(repositories, journal.command, journalRun(result.run));
      return { state: "applied" as const, run: result.run };
    });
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
      // A pause Resume withdrew after the step stopped releases the run unpaused, to continue from its checkpoint.
      const pause = next.interrupt === "paused" && source.run.pause !== undefined ? { ...source.run.pause, state: "paused" as const, pausedAt: now } : undefined;
      const result = repositories.runs.setPause({ runId: request.runId, claim: request.claim, expectedVersion: source.run.version, now, acknowledge: true, pause });
      if (result.state === "conflict") return refused({ reason: "lost" });
      this.recordJournal(repositories, journal.command, journalRun(result.run));
      return { state: "applied" as const, run: result.run };
    });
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
      const violation = runTransitionViolation(current.run.lifecycle, request.lifecycle);
      if (violation !== undefined || request.lifecycle.state === "terminal"
        || ("workerId" in request.lifecycle && request.lifecycle.workerId !== held.workerId)) {
        return refused({ reason: "illegal-transition", from: current.run.lifecycle.state,
          to: request.lifecycle.state, message: violation === undefined ? "worker transition cannot replace ownership or settle" : violation });
      }
      this.assertCurrentExecution({ runId: request.runId, claim: request.claim });
      if (request.lifecycle.state === "validating" || request.lifecycle.state === "running") {
        authenticateWorkbookReferenceExecution(repositories, current.run);
      }
      const result = repositories.runs.transition({ runId: request.runId, claim: request.claim,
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
        .every(intent => intent.status === "committed" || intent.status === "observed-present")) {
        const cancelled = cancelClaim(this.dependencies, this.#operationPort, repositories, { kind: "cancelled", commandId: request.commandId,
          runId: request.runId, expectedVersion: request.expectedVersion, claim: request.claim, endedAt: request.now });
        if (cancelled.state !== "applied") return cancelled;
        this.recordJournal(repositories, journal.command, journalRun(cancelled.run), previous.run.lifecycle);
        return cancelled;
      }
      const run = this.dependencies.database.recoverCrashedRun(request, lock);
      this.recordJournal(repositories, journal.command, journalRun(run), previous.run.lifecycle);
      return { state: "applied", run };
    });
  }

  terminalize(input: unknown, descriptor: AnyWorkflowDescriptor, factoryAuthorization?: object): RunMutationOutcome {
    return terminalizeRun(this.dependencies, this.#operationPort, input, descriptor, factoryAuthorization);
  }

  requeue(input: unknown): RunRecoveryOutcome {
    return requeueRun(this.dependencies, this.#operationPort, input);
  }

  retry(input: unknown, descriptor: AnyWorkflowDescriptor, publication?: RunQueuedPublication): RunMutationOutcome | RunExistence {
    return retryRun(this.dependencies, this.#operationPort, input, descriptor, publication);
  }

  recover(input: unknown, descriptor: AnyWorkflowDescriptor, publication?: RunQueuedPublication): RunMutationOutcome | RunExistence {
    return recoverRun(this.dependencies, this.#operationPort, input, descriptor, publication);
  }

  continueDelegations(parent: RunRecord, sourceCommandId: string, relatedRunChanges: RelatedRunChange[] = []): readonly RunRecord[] {
    return this.dependencies.database.withAuthorityTransaction(repositories => {
      const replacements: RunRecord[] = [];
      for (const { group } of continuationDelegationGroups(repositories, parent.envelope)) {
        for (const member of group.children) {
          const child = member.child;
          if (child.lifecycle.state !== "terminal" || !["failed", "interrupted"].includes(child.lifecycle.outcome)) continue;
          const descriptor = this.dependencies.resolveDescriptor?.(child.envelope.workflow);
          if (descriptor === undefined) throw new Error("delegation-continuation-descriptor-unavailable");
          const outcome = this.recover({
            commandId: lifecycleCommandId("continuation-child-retry", { ownerRunId: parent.envelope.runId, previousRunId: child.envelope.runId }),
            sourceCommandId, runId: child.envelope.runId, expectedVersion: child.version,
            continuationOwner: { runId: parent.envelope.runId, version: parent.version, attempt: parent.envelope.attempt },
            runtimeConfig: selectRunRuntime(repositories), appVersion: parent.appVersion,
          }, descriptor, { ...protectedSubjectDisplay(retainedRunProtectedBindings(child), () => ({
            title: workflowPlanning(descriptor).title(child.input.parsed.value),
            subtitle: workflowPlanning(descriptor).subtitle(child.input.parsed.value),
          })), actorId: "local-operator" });
          if (outcome.state === "refused") throw new RunContinuationRefusedError(`run-continuation-child-${outcome.refusal.reason}`);
          const replacement = requireLifecycleApplied(outcome);
          if ((outcome.state === "applied" || outcome.state === "applied-already") && "run" in outcome) relatedRunChanges.push(...outcome.relatedRunChanges ?? []);
          replacements.push(replacement);
          replacements.push(...this.continueDelegations(replacement, sourceCommandId, relatedRunChanges));
        }
      }
      return replacements;
    });
  }

  delete(input: unknown): RunDeletionOutcome {
    const request = CanonicalDeleteRequestSchema.parse(input);
    try {
      return this.deleteTree(request);
    } catch (error) {
      if (error instanceof RunDeletionRefusedError) return refused({ reason: error.reason });
      throw error;
    }
  }

  clearHistory(input: unknown): ClearRunHistoryResult {
    const request = RunHistoryCommandSchema.parse(input);
    try {
      return this.dependencies.database.withAuthorityTransaction((repositories): ClearRunHistoryResult => {
        const journal = this.inspectJournal(repositories, "clear-history", request, { kind: "none" });
        if (journal.state === "divergent") return { state: "refused", commandId: request.commandId, reason: "replay-divergent" };
        if (journal.state === "replay") {
          return this.replayHistoryDeletion(repositories, journal);
        }
        const runs = repositories.runs.listWorkflows().flatMap(workflow => repositories.runs.listByWorkflow(workflow));
        if (runs.some(run => run.lifecycle.state !== "terminal")) return { state: "refused", commandId: request.commandId, reason: "active-runs" };
        const leaves: RunRecord[] = [];
        const visited = new Set<string>();
        const collect = (run: RunRecord): void => {
          if (visited.has(run.envelope.runId)) throw new Error("run-history-parent-cycle");
          visited.add(run.envelope.runId);
          for (const child of repositories.runs.listChildren(run.envelope.runId)) collect(child);
          leaves.push(run);
        };
        for (const root of runs.filter(run => run.envelope.parent === undefined)) collect(root);
        if (visited.size !== runs.length) throw new Error("run-history-disconnected-members");
        const now = this.dependencies.clock.now().toISOString();
        const cascadeRunIds = leaves.map(run => run.envelope.runId);
        const deletions = leaves.map(run => ({ runId: run.envelope.runId, commandId: request.commandId, now, cascadeRunIds, origin: "storage" as const }));
        repositories.lifecycleJournal.insertCommand(journal.command);
        for (const deletion of deletions) repositories.runs.assertDeletionAllowed(deletion);
        for (const deletion of deletions) repositories.runs.delete(deletion);
        this.recordJournal(repositories, journal.command, { kind: "history-deletion", runIds: cascadeRunIds });
        return { state: "cleared", commandId: request.commandId, deletedRuns: leaves.length };
      });
    } catch (error) {
      if (error instanceof RunDeletionRefusedError) return { state: "refused", commandId: request.commandId, reason: error.reason };
      throw error;
    }
  }

  clearHistoryResult(input: unknown): ClearRunHistoryResult {
    const request = RunHistoryCommandSchema.parse(input);
    return this.dependencies.database.withAuthorityReadSnapshot(() => {
      const repositories = this.dependencies.database.authority;
      const journal = this.inspectJournal(repositories, "clear-history", request, { kind: "none" });
      if (journal.state === "new") return { state: "not-recorded", commandId: request.commandId };
      if (journal.state === "divergent") return { state: "refused", commandId: request.commandId, reason: "replay-divergent" };
      return this.replayHistoryDeletion(repositories, journal);
    });
  }

  private replayHistoryDeletion(repositories: AuthorityRepositories, journal: Extract<LifecycleJournalInspection, { state: "replay" }>): ClearRunHistoryResult {
    if (journal.result.kind !== "history-deletion") throw new Error("run-history-replay-result-mismatch");
    for (const id of journal.result.runIds) {
      if (repositories.deletedRuns.get(id)?.commandId !== journal.command.commandId || repositories.runs.get(id) !== undefined)
        throw new Error("run-history-replay-tombstone-mismatch");
    }
    return { state: "cleared", commandId: journal.command.commandId, deletedRuns: journal.result.runIds.length };
  }

  purge(input: unknown): RunPurgeOutcome {
    const request = CanonicalPurgeRequestSchema.parse(input);
    return this.dependencies.database.withAuthorityTransaction((repositories): RunPurgeOutcome => {
      const journal = this.inspectJournal(repositories, "purge", request, { kind: "none" });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayPurge(journal.result);
      const bundle = repositories.diagnosticBundles.get(request.bundleId);
      const now = this.dependencies.clock.now().toISOString();
      if (bundle !== undefined
        && (bundle.retention.kind !== "ordinary"
          || Date.parse(bundle.retention.purgeAfter) > Date.parse(now))) {
        return refused({ reason: "retention-not-due" });
      }
      const disposition = repositories.diagnosticBundles.purge(request.bundleId, now);
      const purged = disposition === "purged" ? 1 : 0;
      this.recordJournal(repositories, journal.command, {
        kind: "purge",
        evidenceClass: request.evidenceClass,
        purged,
      });
      return { state: "purged", evidenceClass: request.evidenceClass, purged };
    });
  }

  private deleteTree(request: z.infer<typeof CanonicalDeleteRequestSchema>): RunDeletionOutcome {
    return this.dependencies.database.withAuthorityTransaction((repositories): RunDeletionOutcome => {
      const journal = this.inspectJournal(repositories, "delete", request,
        { kind: "version", expectedVersion: request.expectedVersion });
      if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
      if (journal.state === "replay") return this.replayDeletion(repositories, journal.result);
      const existence = this.read(request.runId);
      if (existence.state === "deleted") return refused({ reason: "tombstoned" });
      if (existence.state === "absent") return existence;
      const { run } = existence;
      if (run.version !== request.expectedVersion) return refused({ reason: "conflict", currentVersion: run.version });
      if (run.envelope.parent !== undefined) return refused({ reason: "is-member" });
      if (run.lifecycle.state !== "terminal") return refused({ reason: "not-terminal" });
      const leaves: RunRecord[] = [];
      const visited = new Set<string>();
      const collect = (parent: RunRecord): void => {
        if (visited.has(parent.envelope.runId)) throw new Error(`cycle in run parent tree ${parent.envelope.runId}`);
        visited.add(parent.envelope.runId);
        for (const child of repositories.runs.listChildren(parent.envelope.runId)) collect(child);
        leaves.push(parent);
      };
      collect(run);
      const active = leaves.find(member => member.lifecycle.state !== "terminal");
      if (active !== undefined) return refused({ reason: "tree-non-terminal", runId: active.envelope.runId });
      const now = this.dependencies.clock.now().toISOString();
      const requests = leaves.map(member => ({ runId: member.envelope.runId, commandId: request.commandId,
        now, cascadeRunIds: leaves.map(member => member.envelope.runId), origin: "queue" as const }));
      repositories.lifecycleJournal.insertCommand(journal.command);
      for (const deletion of requests) repositories.runs.assertDeletionAllowed(deletion);
      const tombstones = requests.map(deletion => repositories.runs.delete(deletion));
      this.recordJournal(repositories, journal.command, { kind: "deletion", runIds: tombstones.map(tombstone => tombstone.runId) });
      return { state: "deleted", tombstones };
    });
  }

  private runtimeMatches(token: RuntimeConfigClaimToken): boolean {
    return runRuntimeMatches(this.dependencies.database.authority, token);
  }

  private inspectJournal(
    repositories: AuthorityRepositories,
    operation: LifecycleOperation,
    request: unknown,
    fence: LifecycleFence,
  ): LifecycleJournalInspection {
    const parsedFence = RunLifecycleCommandFenceSchema.parse(fence);
    const commandId = CommandIdSchema.parse((request as { commandId?: unknown }).commandId);
    let fingerprintInput = request;
    if (operation === "create") {
      const create = CanonicalCreateRunRequestSchema.parse(request);
      fingerprintInput = valueFreeProtectedData(create, retainedRunProtectedBindings({
        envelope: { workflow: create.workflow }, input: create.input,
      }));
    }
    const requestFingerprint = FingerprintSchema.parse(sha256Hex(
      `hrauto:run-lifecycle-command:v1\0${operation}\0${canonicalJsonStringify(fingerprintInput)}`,
    ));
    const existing = repositories.lifecycleJournal.getCommand(commandId);
    const audit = repositories.lifecycleJournal.findAuditByCommand(commandId);
    if (existing === undefined) {
      if (audit !== undefined) throw new Error(`run lifecycle command ${commandId} has an audit without its command`);
      return {
        state: "new",
        command: RunLifecycleCommandRecordSchema.parse({
          kind: "run-lifecycle",
          commandId,
          operation,
          requestFingerprint,
          request: fingerprintInput,
          fence: parsedFence,
          recordedAt: this.dependencies.clock.now().toISOString(),

        }),
      };
    }
    if (!("kind" in existing) || existing.kind !== "run-lifecycle"
      || existing.operation !== operation
      || existing.requestFingerprint !== requestFingerprint
      || canonicalJsonStringify(existing.request) !== canonicalJsonStringify(fingerprintInput)
      || canonicalJsonStringify(existing.fence) !== canonicalJsonStringify(parsedFence)) {
      return { state: "divergent" };
    }
    if (audit === undefined) throw new Error(`run lifecycle command ${commandId} has no audit`);
    if (!("kind" in audit) || audit.kind !== "run-lifecycle"
      || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(existing)) {
      throw new Error(`run lifecycle command ${commandId} has a mismatched audit`);
    }
    return { state: "replay", command: existing, result: audit.result };
  }

  private recordLifecycleEvent(repositories: AuthorityRepositories, operation: LifecycleOperation,
    commandId: string, run: RunRecord): void {
    if (operation === "terminalize" && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done"
      && run.delegationRefresh !== undefined) {
      const initial = repositories.runResults.getInitialSettlement(run.envelope.runId);
      const descriptor = this.dependencies.resolveDescriptor?.(run.envelope.workflow);
      const authorization = descriptor === undefined ? undefined : authorizeWorkflowDelegationRefresh(descriptor, run);
      const accounting = authorization === undefined ? undefined : workflowDelegationAccounting(authorization, run);
      const nodeId = accounting?.recompute.at(-1);
      if (initial !== undefined && initial.run.version < run.version && nodeId !== undefined)
        createNoteTimelineWriter({ repository: repositories.timelineEvents, clock: this.dependencies.clock }).emitRunLog({
          workflow: run.envelope.workflow, level: "step", message: "Member retry updated this outcome. The earlier receipt is retained.",
          address: { runId: run.envelope.runId, attempt: run.envelope.attempt, traceId: run.envelope.traceId,
            spanPath: taskSpanPath(run.envelope.traceId, NodeIdSchema.parse(nodeId), 1, run.claimGeneration) },
        }, run);
    }
    if (["claim-next", "transition", "worker-transition", "terminalize", "requeue", "recover-crash"].includes(operation)) {
      const lifecycle = run.lifecycle;
      if (lifecycle.state === "parked-write") {
        const intent = repositories.writeIntents.get(lifecycle.writeIntentId);
        if (intent === undefined || (intent.status !== "parked" && intent.status !== "attempting")
          || intent.generation !== lifecycle.intentGeneration
          || intent.workflowId !== run.envelope.workflow || intent.itemId !== run.envelope.itemId
          || intent.bindingProof.runId !== intent.runId || intent.bindingProof.attempt !== intent.runAttempt) {
          throw new Error("timeline-parked-write-owner-mismatch");
        }
        const owner = repositories.runs.get(intent.runId);
        if (owner === undefined || owner.envelope.workflow !== intent.workflowId || owner.envelope.itemId !== intent.itemId
          || owner.envelope.attempt < intent.runAttempt) throw new Error("timeline-parked-write-owner-mismatch");
        const spanPath = intent.bindingProof.afterPrepareSpanPath;
        const prefix = `${owner.envelope.traceId}/`;
        const parsedNode = NodeIdSchema.safeParse(spanPath.startsWith(prefix) && spanPath.endsWith("/prepare")
          ? spanPath.slice(prefix.length, -"/prepare".length) : undefined);
        if (!parsedNode.success) throw new Error("timeline-parked-write-node-mismatch");
        const nodeId = parsedNode.data;
        const now = this.dependencies.clock.now();
        repositories.timelineEvents.append({ schemaVersion: 1,
          eventId: lifecycleCommandId("timeline-lifecycle", commandId),
          workflow: run.envelope.workflow, scope: { kind: "run", runId: run.envelope.runId },
          occurredAt: lifecycle.parkedAt, recordedAt: now.toISOString(), retentionDate: localDatePart(now),
          source: { kind: "native" }, payload: { kind: "write-parked", workflow: run.envelope.workflow,
            runId: run.envelope.runId, attempt: run.envelope.attempt, traceId: run.envelope.traceId,
            nodeId, writeIntentId: intent.writeIntentId, generation: intent.generation },
        });
        return;
      }
      const event = operation === "claim-next" && lifecycle.state === "claimed"
        ? { t: "run.claimed", workerId: lifecycle.workerId, claimGeneration: run.claimGeneration }
        : lifecycle.state === "terminal"
          ? { t: "span.ended", kind: "run", outcome: lifecycle.outcome,
              ...(run.completion === undefined ? {} : run.completion.claim),
              ...(lifecycle.outcome === "failed" ? { failureId: lifecycle.failureId } : {}) }
          : lifecycle.state === "parked-gate"
            ? { t: "gate.opened", gate: lifecycle.gateId }
            : operation === "requeue" && lifecycle.state === "queued" && lifecycle.requeuedFrom !== undefined
              ? { t: "run.requeued", cause: lifecycle.requeuedFrom, nextAttempt: run.envelope.attempt }
              : undefined;
      if (event !== undefined) {
        const now = this.dependencies.clock.now();
        const occurredAt = lifecycle.state === "terminal" ? lifecycle.endedAt
          : lifecycle.state === "claimed" ? lifecycle.claimedAt
            : lifecycle.state === "parked-gate" ? lifecycle.parkedAt : run.updatedAt;
        repositories.timelineEvents.append({ schemaVersion: 1,
          eventId: lifecycleCommandId("timeline-lifecycle", commandId),
          workflow: run.envelope.workflow, scope: { kind: "run", runId: run.envelope.runId },
          occurredAt, recordedAt: now.toISOString(), retentionDate: localDatePart(now),
          source: { kind: "native" }, payload: { kind: "span", event: {
            ...event, pid: this.dependencies.lifecycleEventProcessId ?? process.pid, ts: occurredAt, workflow: run.envelope.workflow,
            runId: run.envelope.runId, attempt: run.envelope.attempt,
            traceId: run.envelope.traceId, spanPath: run.envelope.traceId,
          } },
        });
      }
    }
  }

  private recordJournal(
    repositories: AuthorityRepositories,
    command: z.infer<typeof RunLifecycleCommandRecordSchema>,
    result: z.input<typeof RunLifecycleCommandAuditRecordSchema>["result"],
    previousLifecycle?: RunRecord["lifecycle"],
  ): void {
    if (result.kind === "run") {
      const run = repositories.runs.get(result.runId);
      if (run === undefined) throw new Error("timeline-lifecycle-owner-missing");
      if (previousLifecycle === undefined
        || canonicalJsonStringify(previousLifecycle) !== canonicalJsonStringify(run.lifecycle)) {
        this.recordLifecycleEvent(repositories, command.operation, command.commandId, run);
      }
    }
    repositories.lifecycleJournal.insertCommand(command);
    repositories.lifecycleJournal.insertAudit({
      kind: "run-lifecycle",
      auditId: command.commandId,
      request: command,
      result,
      completedAt: this.dependencies.clock.now().toISOString(),
    });
    // A rename of a settled run is not its terminal evidence.
    const presentation = typeof command.request === "object" && command.request !== null && "displayName" in command.request;
    if (result.kind === "run" && !presentation) {
      this.dependencies.database.settleLifecycleTerminalEvidence(command.commandId);
      const run = repositories.runs.get(result.runId);
      if (run?.lifecycle.state === "terminal" && run.envelope.parent !== undefined) repositories.dependencies.reconcile(run.envelope.parent.runId, this.dependencies.clock.now().toISOString());
    }
  }

  private replayRun(
    result: z.infer<typeof RunLifecycleCommandAuditRecordSchema>["result"],
  ): RunMutationOutcome {
    if (result.kind !== "run") throw new Error(`expected a run replay, found ${result.kind}`);
    const existence = this.read(result.runId);
    if (existence.state === "deleted") {
      return { state: "applied-already", tombstone: existence.tombstone, appliedVersion: result.appliedVersion };
    }
    if (existence.state === "absent") {
      throw new Error(`applied run lifecycle command names ${result.runId}, which is absent without a tombstone`);
    }
    if (existence.run.lifecycle.state === "terminal" && existence.run.lifecycle.outcome !== "interrupted") {
      const resultRecord = this.dependencies.database.authority.runResults.get(result.runId);
      if (resultRecord === undefined) throw new Error("terminal-evidence-result-missing");
    }
    return { state: "applied-already", run: existence.run };
  }

  private replayDeletion(
    repositories: AuthorityRepositories,
    result: z.infer<typeof RunLifecycleCommandAuditRecordSchema>["result"],
  ): RunDeletionOutcome {
    if (result.kind !== "deletion") throw new Error(`expected a deletion replay, found ${result.kind}`);
    const tombstones = result.runIds.map((runId) => {
      const tombstone = repositories.deletedRuns.get(runId);
      if (tombstone === undefined) {
        throw new Error(`applied deletion command names ${runId}, which has no tombstone`);
      }
      return tombstone;
    });
    return { state: "applied-already", tombstones };
  }

  private replayPurge(
    result: z.infer<typeof RunLifecycleCommandAuditRecordSchema>["result"],
  ): RunPurgeOutcome {
    if (result.kind !== "purge" || result.evidenceClass !== "diagnostic-bundle") {
      throw new Error(`expected a diagnostic-bundle purge replay, found ${result.kind}`);
    }
    return {
      state: "applied-already",
      evidenceClass: "diagnostic-bundle",
      purged: result.purged,
    };
  }
}

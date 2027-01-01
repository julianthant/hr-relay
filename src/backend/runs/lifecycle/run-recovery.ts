import { authorizeLaunchRetry } from "./failed-launch.js";
import { launchRefusal } from "../start/launch-modes.js";
import type { z } from "zod";
import type { RunExistence } from "../../../models/config/authority.js";
import { nextAttemptEnvelope } from "../../../models/run/envelope.js";
import { runClaim, RunRecordSchema, type RunRecord } from "../../../models/run/record.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import type { RunLifecycleCommandRecordSchema } from "../../../rules/commands/commands.js";
import { deriveTraceId, lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { ActorIdSchema, RunIdSchema, type Fingerprint } from "../../../rules/identity/ids.js";
import { deriveWriteAuthorityReason } from "../../../rules/write-safety/write-safety.js";
import {
  authorizeWorkflowDelegationRefresh,
  descriptorRuntimeNodes,
  workflowDelegationAccounting,
  type AnyWorkflowDescriptor,
} from "../../../workflow-kit/workflow.js";
import { currentBuildId } from "../../runtime/build-id.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { prepareDelegationRetry } from "../../storage/sqlite/delegation-retry-authority.js";
import { DelegationRetryRequestSchema } from "../../storage/sqlite/delegation-contracts.js";
import { finishedEmergencyContactFilingAncestors } from "../../storage/sqlite/emergency-contact-filing-retry.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import {
  CanonicalRecoverRunRequestSchema,
  CanonicalRequeueRequestSchema,
  CanonicalRetrySourceRequestSchema,
} from "../../storage/sqlite/run-store-contracts.js";
import { runSettingsAvailable, selectNewRunIdentity } from "../settings/run-settings.js";
import { protectedSubjectDisplay, ProtectedSubjectDisplayRefusedError } from "../start/protected-input.js";
import { assertRunRecoveryCommandScope, planDelegatedRetry, planRunRecovery } from "../start/recovery-plan.js";
import { assertOcrChildRetryCurrent, assertOcrRecoverySnapshotCurrent } from "./ocr-review-authority.js";
import { runRuntimeMatches } from "./run-claim-admission.js";
import { journalRun, refused, requireLifecycleApplied } from "./run-lifecycle-outcome.js";
import type { RelatedRunChange, RunMutationOutcome, RunQueuedPublication, RunRecordOperationPort,
  RunRecordServiceDependencies, RunRecoveryOutcome } from "./run-record-service.js";
type RecoveryDependencies = Pick<RunRecordServiceDependencies, "clock" | "ids" | "admitQueuedRun" | "inquiryReceipt" | "publishQueued" | "resolveDescriptor"> & {
  readonly database: Pick<AuthorityDatabase, "authority" | "withAuthorityTransaction"> & Readonly<{ runLifecycle: Pick<AuthorityDatabase["runLifecycle"], "evidenceSchemaHash"> }>;
};
type RecoveryPort = Pick<RunRecordOperationPort,
  "read" | "inspectJournal" | "recordJournal" | "replayRun" | "transitionRun" | "enqueue" | "pause">;
export function requeue(dependencies: RecoveryDependencies, port: RecoveryPort, input: unknown): RunRecoveryOutcome {
  const request = CanonicalRequeueRequestSchema.parse(input);
  return dependencies.database.withAuthorityTransaction((repositories): RunRecoveryOutcome => {
    const journal = port.inspectJournal(repositories, "requeue", request, {
      kind: "version",
      expectedVersion: request.expectedVersion,
    });
    if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
    if (journal.state === "replay") return port.replayRun(journal.result);
    const existence = port.read(request.runId);
    if (existence.state !== "present") return existence;
    const { run } = existence;
    if (run.version !== request.expectedVersion) {
      return refused({ reason: "conflict", currentVersion: run.version });
    }
    const held = runClaim(run);
    const denied = requeueRefusal(run, request, held);
    if (denied !== undefined) return denied;
    const now = dependencies.clock.now().toISOString();
    const recovery = parkUnfinished(repositories, port, { run, request, held, now, journal });
    if (recovery !== undefined) return recovery;
    const result = run.cancelRequested === true && held !== undefined
      ? port.transitionRun(repositories, {
          runId: request.runId,
          expectedVersion: request.expectedVersion,
          claim: request.claim ?? { workerId: held.workerId, claimGeneration: held.claimGeneration },
          lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now },
          now,
        })
      : port.transitionRun(repositories, {
          runId: request.runId,
          expectedVersion: request.expectedVersion,
          ...(request.claim === undefined ? {} : { claim: request.claim }),
          lifecycle: {
            state: "queued",
            requeuedFrom: request.cause,
            ...(request.notBefore === undefined ? {} : { notBefore: request.notBefore }),
          },
          now,
        });
    if (result.state === "conflict") {
      return request.claim === undefined
        ? refused({ reason: "conflict", currentVersion: result.currentVersion })
        : refused({ reason: "lost" });
    }
    port.recordJournal(repositories, journal.command, journalRun(result.run));
    return { state: "applied", run: result.run };
  });
}
type RequeueRequest = z.infer<typeof CanonicalRequeueRequestSchema>;
type Held = ReturnType<typeof runClaim>;
function requeueRefusal(run: RunRecord, request: RequeueRequest, held: Held) {
  if (held !== undefined) {
    if (request.claim !== undefined
      && (request.claim.workerId !== held.workerId
        || request.claim.claimGeneration !== held.claimGeneration)) {
      return refused({ reason: "lost" });
    }
    if (request.claim === undefined) {
      return refused({
        reason: "illegal-transition",
        from: run.lifecycle.state,
        to: "queued",
        message: "a claimed run requires its claim fence",
      });
    }
  } else if (!(run.lifecycle.state === "terminal" && run.lifecycle.outcome === "interrupted" && run.lifecycle.launchFailure === undefined)) {
    return refused({
      reason: "illegal-transition",
      from: run.lifecycle.state,
      to: "queued",
      message: "only an owned or terminal interrupted run may be requeued",
    });
  }
}
function parkUnfinished(repositories: AuthorityRepositories, port: RecoveryPort, context: {
  run: RunRecord; request: RequeueRequest; held: Held; now: string;
  journal: Extract<ReturnType<RecoveryPort["inspectJournal"]>, { state: "new" }>;
}): RunRecoveryOutcome | undefined {
  const { run, request, held, now, journal } = context;
  let unfinished = repositories.writeIntents.listAttemptingByItem({
    workflowId: run.envelope.workflow, itemId: run.envelope.itemId,
  })[0] ?? repositories.writeIntents.listByRun(request.runId).find(intent => intent.status === "parked");
  if (unfinished !== undefined) {
    let message = unfinished.status === "parked" ? unfinished.message
      : `run ${request.runId} has an unfinished attempting write intent ${unfinished.writeIntentId}; recovery must settle it before release`;
    if (held === undefined || (run.lifecycle.state !== "running" && unfinished.status !== "parked")) return {
      state: "recovery-required", run, writeIntentId: unfinished.writeIntentId,
      intentGeneration: unfinished.generation, parked: false, message,
    };
    if (unfinished.status === "parked" && unfinished.recheck !== undefined) {
      unfinished = repositories.writeIntents.parkRecheck({ writeIntentId: unfinished.writeIntentId, generation: unfinished.generation,
        expectedVersion: unfinished.version, commandId: unfinished.recheck.commandId, code: "unknown",
        message: "The write check lost its worker claim; check again to read the target system.",
        authorityReason: deriveWriteAuthorityReason("recovery-probe-unknown", "authority-row", "recheck-claim-lost"), now });
      if (unfinished.status !== "parked") throw new Error("write-recheck-park-required");
      message = unfinished.message;
    }
    const parked = port.transitionRun(repositories, { runId: request.runId, expectedVersion: request.expectedVersion,
      claim: { workerId: held.workerId, claimGeneration: held.claimGeneration },
      lifecycle: { state: "parked-write", writeIntentId: unfinished.writeIntentId,
        intentGeneration: unfinished.generation, parkedAt: now, code: unfinished.status === "parked" ? unfinished.parkedCode : "unknown", message }, now });
    if (parked.state !== "applied") return refused({ reason: "lost" });
    port.recordJournal(repositories, journal.command, journalRun(parked.run));
    return { state: "recovery-required", run: parked.run, writeIntentId: unfinished.writeIntentId,
      intentGeneration: unfinished.generation, parked: true, message };
  }
}
type SuccessorRequest = { input: unknown; descriptor: AnyWorkflowDescriptor; publication?: RunQueuedPublication };
export function retry(
  dependencies: RecoveryDependencies,
  port: RecoveryPort,
  { input, descriptor, publication }: SuccessorRequest,
): RunMutationOutcome | RunExistence {
  const request = CanonicalRetrySourceRequestSchema.parse(input);
  descriptorRuntimeNodes(descriptor);
  return dependencies.database.withAuthorityTransaction((repositories): RunMutationOutcome | RunExistence => {
    const journal = port.inspectJournal(repositories, "retry", request, {
      kind: "version",
      expectedVersion: request.expectedVersion,
    });
    if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
    if (journal.state === "replay") return port.replayRun(journal.result);
    const source = port.read(request.runId);
    if (source.state === "deleted") return refused({ reason: "source-deleted" });
    if (source.state === "absent") return source;
    const { run } = source;
    if (run.version !== request.expectedVersion) return refused({ reason: "conflict", currentVersion: run.version });
    if (repositories.runs.admission().state !== "open") return refused({ reason: "policy-refused" });
    if (source.disposition !== "live" || run.lifecycle.state !== "terminal") return refused({ reason: "invalid-state" });
    if (run.lifecycle.launchFailure && !authorizeLaunchRetry(repositories, run, descriptor, request)) return refused({ reason: "policy-refused" });
    assertOcrChildRetryCurrent(repositories, port, run);
    return retryAttempt({ dependencies, port, repositories, run, descriptor }, request, journal.command, publication);
  });
}

type AttemptSource = { dependencies: RecoveryDependencies; port: RecoveryPort; repositories: AuthorityRepositories; run: RunRecord; descriptor: AnyWorkflowDescriptor };

function retryAttempt(source: AttemptSource, request: z.infer<typeof CanonicalRetrySourceRequestSchema>,
  command: z.infer<typeof RunLifecycleCommandRecordSchema>, publication?: RunQueuedPublication): RunMutationOutcome {
  const { dependencies, repositories, run, descriptor } = source;
  const delegation = run.envelope.parent === undefined ? undefined : prepareDelegationRetry(repositories,
    run, { ...request, refreshAuthorization: parentRefreshAuthorization(dependencies, repositories, run) });
  if (delegation !== undefined && (repositories.runtimeConfig.get()?.configFingerprint !== run.envelope.configFingerprint
    || request.runtimeConfig.configFingerprint !== run.envelope.configFingerprint)) return refused({ reason: "runtime-stale" });
  if (descriptor.id !== run.envelope.workflow || descriptor.version !== run.envelope.descriptorVersion
    || descriptor.contractFingerprint !== run.envelope.contractFingerprint) {
    return refused({ reason: "schema-mismatch", digest: run.envelope.contractFingerprint });
  }
  if (!runRuntimeMatches(dependencies.database.authority, request.runtimeConfig)) return refused({ reason: "runtime-stale" });
  const continuation = delegation === undefined || delegation.scope !== undefined ? undefined : planDelegatedRetry(repositories, descriptor, run, {
    sourceCommandId: delegation.source.commandId,
    schemaReader: dependencies.database.runLifecycle.evidenceSchemaHash.bind(dependencies.database.runLifecycle),
  }).continuation;
  return enqueueSuccessorAttempt(source, {
    kind: "retry", command, delegation, continuation, appVersion: request.appVersion, publication,
  });
}

export function recover(
  dependencies: RecoveryDependencies,
  port: RecoveryPort,
  { input, descriptor, publication }: SuccessorRequest,
): RunMutationOutcome | RunExistence {
  const request = CanonicalRecoverRunRequestSchema.parse(input);
  descriptorRuntimeNodes(descriptor);
  return dependencies.database.withAuthorityTransaction((repositories): RunMutationOutcome | RunExistence => {
    assertRecoveryScope(repositories, request);
    const journal = port.inspectJournal(repositories, "recover", request, {
      kind: "version",
      expectedVersion: request.expectedVersion,
    });
    if (journal.state === "divergent") return refused({ reason: "replay-divergent" });
    if (journal.state === "replay") return port.replayRun(journal.result);
    const source = port.read(request.runId);
    if (source.state === "deleted") return refused({ reason: "source-deleted" });
    if (source.state === "absent") return source;
    const { run } = source;
    if (run.version !== request.expectedVersion) return refused({ reason: "conflict", currentVersion: run.version });
    if (repositories.runs.admission().state !== "open") return refused({ reason: "policy-refused" });
    if (source.disposition !== "live" || run.lifecycle.state !== "terminal" || run.lifecycle.launchFailure !== undefined || !["failed", "interrupted"].includes(run.lifecycle.outcome)) return refused({ reason: "invalid-state" });
    if (run.envelope.parent !== undefined && run.lifecycle.outcome === "interrupted")
      throw new RunContinuationRefusedError("run-recovery-interrupted-child-terminal-proof-unavailable");
    assertOcrChildRetryCurrent(repositories, port, run, request.continuationOwner);
    return recoverAttempt({ dependencies, port, repositories, run, descriptor }, request, journal.command, publication);
  });
}

function assertRecoveryScope(repositories: AuthorityRepositories, request: z.infer<typeof CanonicalRecoverRunRequestSchema>) {
  if (request.continuationOwner === undefined) {
    const command = assertRunRecoveryCommandScope(repositories, request.sourceCommandId);
    if (command.target.runId !== request.runId
    || command.target.expectedVersion !== request.expectedVersion
    || request.commandId !== lifecycleCommandId("operator-recover-run", command.commandId))
      throw new RunContinuationRefusedError("run-recovery-command-binding-mismatch");
  }
}

function recoverAttempt(source: AttemptSource, request: z.infer<typeof CanonicalRecoverRunRequestSchema>,
  command: z.infer<typeof RunLifecycleCommandRecordSchema>, publication?: RunQueuedPublication): RunMutationOutcome {
  const { dependencies, port, repositories, run, descriptor } = source;
  const delegation = run.envelope.parent === undefined ? undefined : prepareDelegationRetry(repositories,
    run, { ...request, refreshAuthorization: parentRefreshAuthorization(dependencies, repositories, run) });
  if (delegation !== undefined && (request.continuationOwner === undefined
    && repositories.runtimeConfig.get()?.configFingerprint !== run.envelope.configFingerprint
    || !runSettingsAvailable(repositories, run.envelope)
    || request.runtimeConfig.configFingerprint !== run.envelope.configFingerprint)) return refused({ reason: "runtime-stale" });
  if (descriptor.id !== run.envelope.workflow || descriptor.version !== run.envelope.descriptorVersion
    || descriptor.contractFingerprint !== run.envelope.contractFingerprint) {
    return refused({ reason: "schema-mismatch", digest: run.envelope.contractFingerprint });
  }
  if (!runRuntimeMatches(dependencies.database.authority, request.runtimeConfig)) return refused({ reason: "runtime-stale" });
  if (request.runtimeConfig.configFingerprint !== run.envelope.configFingerprint) return refused({ reason: "runtime-stale" });
  const options = {
    sourceCommandId: request.sourceCommandId,
    schemaReader: dependencies.database.runLifecycle.evidenceSchemaHash.bind(dependencies.database.runLifecycle),
  };
  const plan = request.continuationOwner === undefined
    ? planRunRecovery(repositories, descriptor, run, options)
    : planDelegatedRetry(repositories, descriptor, run, { ...options, continuationOwner: request.continuationOwner });
  assertOcrRecoverySnapshotCurrent(repositories, port, run, workflowId => dependencies.resolveDescriptor?.(workflowId));
  return enqueueSuccessorAttempt(source, {
    kind: "recover", command, delegation, continuation: plan.continuation,
    continuationOwner: request.continuationOwner, appVersion: request.appVersion, publication,
  });
}
type SuccessorAttempt = {
  command: z.infer<typeof RunLifecycleCommandRecordSchema>;
  delegation: ReturnType<typeof prepareDelegationRetry> | undefined;
  appVersion: RunRecord["appVersion"];
  publication: RunQueuedPublication | undefined;
} & (
  | { kind: "retry"; continuation: RunRecord["envelope"]["continuation"] }
  | {
    kind: "recover";
    continuation: NonNullable<RunRecord["envelope"]["continuation"]>;
    continuationOwner: z.infer<typeof DelegationRetryRequestSchema>["continuationOwner"];
  }
);
function successorRecord({ dependencies, repositories, run, descriptor }: AttemptSource, attempt: SuccessorAttempt, runId: string, now: string) {
  const { delegation, continuation, appVersion } = attempt;
  const { workflow, itemId } = run.envelope;
  const item = { workflow, itemId };
  const envelope = nextAttemptEnvelope(run.envelope, repositories.runs.nextItemAttempt(item));
  delete envelope.recovery;
  delete envelope.sourceBound;
  delete envelope.continuation;
  return RunRecordSchema.parse({
    envelope: {
      ...(delegation === undefined ? selectNewRunIdentity(repositories, envelope) : envelope),
      runId, traceId: deriveTraceId(descriptor.code, runId, dependencies.clock),
      retryOf: run.envelope.runId, enqueuedAt: now,
      buildId: attempt.kind === "retry" ? approvalBuildId(repositories, envelope.parent) : envelope.buildId,
      ...(continuation === undefined ? {} : { continuation }),
    },
    input: run.input, lifecycle: { state: "queued" }, claimGeneration: 0,
    runNumber: repositories.runs.nextWorkflowRunNumber(workflow),
    ...(run.sessionId === undefined ? {} : { sessionId: run.sessionId }),
    ...(appVersion === undefined ? {} : { appVersion }),
    version: 1, createdAt: now, updatedAt: now,
  });
}
function enqueueSuccessorAttempt(source: AttemptSource, attempt: SuccessorAttempt): RunMutationOutcome {
  const { dependencies, port, repositories, run, descriptor } = source;
  const { command, delegation, publication } = attempt;
  const { workflow, itemId } = run.envelope;
  const message = launchRefusal(descriptor, run.envelope.dryRun, { reader: dependencies.inquiryReceipt, edgeId: run.envelope.parent?.edgeId, inputs: [run.input.parsed.value] });
  if (message !== undefined) {
    const registeredRetry = attempt.kind === "retry" && dependencies.resolveDescriptor?.(workflow) === descriptor;
    return refused({ reason: "policy-refused", ...(registeredRetry ? { message } : {}) });
  }
  const item = { workflow, itemId };
  if (descriptor.enqueue === "reject-active" && repositories.runs.listByItem(item)
    .some(entry => entry.lifecycle.state !== "terminal")) return refused({ reason: "policy-refused" });
  const runId = RunIdSchema.parse(dependencies.ids.uuid());
  if (repositories.deletedRuns.get(runId) !== undefined) return refused({ reason: "tombstoned" });
  if (repositories.runs.get(runId) !== undefined) return refused({ reason: "identity-conflict", field: "runId" });
  const now = dependencies.clock.now().toISOString();
  const next = successorRecord(source, attempt, runId, now);
  if (next.envelope.parent === undefined) dependencies.admitQueuedRun?.(next);
  port.enqueue(repositories, next);
  recordAdmission(repositories, next, publication);
  port.recordJournal(repositories, command, journalRun(next));
  const relatedRunChanges = delegation === undefined ? [] : activateDelegationRetry(
    source, delegation, { next, now, continuationOwner: attempt.kind === "recover" ? attempt.continuationOwner : undefined },
  );
  dependencies.publishQueued(next, publication);
  return { state: "applied", run: next, relatedRunChanges };
}

function activateDelegationRetry({ dependencies, port, repositories, run }: AttemptSource,
  delegation: ReturnType<typeof prepareDelegationRetry>,
  { next, now, continuationOwner }: { next: RunRecord; now: string; continuationOwner: z.infer<typeof DelegationRetryRequestSchema>["continuationOwner"] }): RelatedRunChange[] {
  const retryRequest = DelegationRetryRequestSchema.parse({
    ...(continuationOwner === undefined ? {} : { continuationOwner }), ...(delegation.scope === undefined ? {} : { scope: delegation.scope }),
    commandId: lifecycleCommandId("delegation-retry", {
    dependencyId: delegation.child.dependency.dependencyId, previousRunId: run.envelope.runId }),
    sourceCommandId: delegation.source.commandId, invocationCommandId: delegation.group.invocation.commandId,
    manifestId: delegation.group.manifest.manifestId, dependencyId: delegation.child.dependency.dependencyId,
    expectedVersion: delegation.child.dependency.version, parentVersion: delegation.parent.version,
    originalRunId: delegation.child.original.envelope.runId, originalAttempt: delegation.child.original.envelope.attempt,
    previousRunId: run.envelope.runId, previousAttempt: run.envelope.attempt, resultDigest: delegation.terminal.result.resultDigest,
    replacementRunId: next.envelope.runId, replacementAttempt: next.envelope.attempt,
    planFingerprint: delegation.group.manifest.manifestFingerprint, policy: delegation.group.manifest.policy });
  const retryJournal = port.inspectJournal(repositories, "delegation-retry", retryRequest, { kind: "version", expectedVersion: retryRequest.expectedVersion });
  if (retryJournal.state !== "new") throw new Error("delegation-retry-replay-divergent");
  repositories.dependencies.activateRetry(retryRequest, now, delegation.refreshAuthorization ?? delegation.accountingAuthorization);
  port.recordJournal(repositories, retryJournal.command, journalRun(next));
  if (delegation.scope !== undefined) return [];
  const change = holdParentAfterChildRetry(dependencies, port, delegation, retryRequest);
  return change === undefined ? [] : [change];
}

export function parentRefreshAuthorization(dependencies: Pick<RecoveryDependencies, "resolveDescriptor">,
  repositories: AuthorityRepositories, child: RunRecord) {
  if (finishedEmergencyContactFilingAncestors(repositories, child) !== undefined) return;
  const parent = child.envelope.parent === undefined ? undefined : repositories.runs.get(child.envelope.parent.runId);
  if (parent === undefined) return;
  const descriptor = dependencies.resolveDescriptor?.(parent.envelope.workflow);
  const authorization = descriptor === undefined ? undefined : authorizeWorkflowDelegationRefresh(descriptor, parent);
  if (authorization !== undefined && workflowDelegationAccounting(authorization, parent) !== undefined) return authorization;
  return parent.lifecycle.state === "parked-gate" || parent.lifecycle.state === "terminal" && parent.lifecycle.outcome === "done"
    || parent.lifecycle.state === "queued" && parent.delegationRefresh !== undefined ? authorization : undefined;
}

function holdParentAfterChildRetry(dependencies: RecoveryDependencies, port: RecoveryPort,
  delegation: ReturnType<typeof prepareDelegationRetry>, retry: z.infer<typeof DelegationRetryRequestSchema>) {
  const authorization = delegation.refreshAuthorization;
  if (authorization !== undefined) dependencies.database.withAuthorityTransaction(repositories =>
    repositories.dependencies.refreshAfterRetry(retry, authorization, dependencies.clock.now().toISOString()));
  const ownerId = retry.continuationOwner?.runId ?? delegation.parent.envelope.runId;
  const owner = port.read(ownerId);
  if (owner.state !== "present") throw new RunContinuationRefusedError("delegation-parent-unavailable");
  if (delegation.group.manifest.join !== "none" && delegation.group.manifest.policy.afterChildRetry === "manual-parent-resume" && owner.run.lifecycle.state !== "terminal") requireLifecycleApplied(port.pause({ commandId: lifecycleCommandId("delegation-manual-pause", retry.commandId),
    runId: ownerId, expectedVersion: owner.run.version }));
  const after = port.read(ownerId);
  if (after.state !== "present") throw new RunContinuationRefusedError("delegation-parent-unavailable");
  const before = ownerId === delegation.parent.envelope.runId ? delegation.parent.version : owner.run.version;
  return after.run.version === before ? undefined : { runId: ownerId, before, after: after.run.version };
}

export function recordAdmission(repositories: AuthorityRepositories, run: RunRecord, publication: RunQueuedPublication | undefined): void {
  if (publication === undefined) return;
  const display = protectedSubjectDisplay(retainedRunProtectedBindings(run), () => publication);
  if (publication.title !== display.title || publication.subtitle !== display.subtitle) throw new ProtectedSubjectDisplayRefusedError();
  repositories.runStateFacts.admit(run.envelope.runId, {
    kind: "admitted", actorId: ActorIdSchema.parse(publication.actorId), title: display.title, subtitle: display.subtitle ?? null,
  });
}

export function approvalBuildId(repositories: AuthorityRepositories, parent: RunRecord["envelope"]["parent"]): Fingerprint {
  if (parent === undefined) return currentBuildId();
  const owner = repositories.runs.get(parent.runId);
  if (owner === undefined) throw new Error(`parent run ${parent.runId} is unavailable; a child cannot inherit its approval build`);
  return owner.envelope.buildId;
}

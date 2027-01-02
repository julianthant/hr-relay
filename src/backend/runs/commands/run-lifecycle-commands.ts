import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { isTerminalRunState, runClaim, type RunRecord } from "../../../models/run/record.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import { descendantPauseCommandId } from "../../../rules/commands/lifecycle-command-id.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { authorizeWorkflowDelegationRefresh, workflowDelegationAccounting, workflowPlanning } from "../../../workflow-kit/workflow.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { currentDelegationManifests, retainedDelegationManifests, selectDelegationGroupForChild } from "../../storage/sqlite/delegation-authority.js";
import { assertDelegationRetryUnwritten } from "../../storage/sqlite/delegation-retry-authority.js";
import { captureDelegationResume, delegationResumeCommandId } from "../../storage/sqlite/delegation-retry-lineage.js";
import { finishedEmergencyContactFilingAncestors } from "../../storage/sqlite/emergency-contact-filing-retry.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { actsOnNotSaved, canCancelWaitingSave, hasUnreadableEnding, holdsWriteAnswer, linkedFailure, SAVE_ANSWER_HOLD } from "../../storage/sqlite/write-answer-authority.js";
import { activeRunsForItem, runTarget, type TargetReference, type VersionChange } from "../lifecycle/run-fan-out.js";
import { lifecycleCommandId, type RelatedRunChange } from "../lifecycle/run-record-service.js";
import { selectRunRuntime } from "../settings/run-settings.js";
import { protectedSubjectDisplay } from "../start/protected-input.js";
import { RerunRefusedError } from "../start/rerun.js";
import { applied, type CommandApplication } from "./command-application.js";
import type { CommandKernelDependencies } from "./command-kernel.js";
import { conflict, reject } from "./command-refusal.js";
import { lifecycleRefusal, lifecycleRun, refuseSupersededLookupRetry, requireDescriptorMatchesEnvelope, requireReadableEnding,
  requireRun, requireStoredRunWorkflow, type RunCommand } from "./run-command-context.js";
export type RunBasicCommand = Extract<RunCommand, { type: "retry" | "cancel" | "bump" | "pause" | "resume" }>;

type RunDeleteCommand = Extract<RunCommand, { type: "delete" }>;

function storedRunDescriptors(dependencies: CommandKernelDependencies) {
  return dependencies.readableDescriptors ?? dependencies.descriptors;
}

function storedRunDescriptor(dependencies: CommandKernelDependencies, request: RunBasicCommand, run: RunRecord) {
  const descriptor = storedRunDescriptors(dependencies).resolve(run.envelope.workflow);
  if (descriptor === undefined) reject(request, "target-not-found", `workflow ${run.envelope.workflow} is not registered in this build`);
  return descriptor;
}

function retrySource(
  dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: RunBasicCommand,
) {
  const current = requireRun(repositories, request, request.target.runId);
  const filingAncestors = finishedEmergencyContactFilingAncestors(repositories, current);
  if (request.requestedBy !== LOCAL_OPERATOR_ACTOR_ID && filingAncestors !== undefined)
    reject(request, "policy-refused", "Emergency Contact filing Retry requires the local operator.");
  if (current.lifecycle.state === "parked-write") {
    reject(
      request,
      "invalid-state",
      `run ${request.target.runId} is parked on write intent ${current.lifecycle.writeIntentId}; `
      + "a parked unknown write uses recheck-write/resolve-write-absent, never generic retry",
    );
  }
  if (!isTerminalRunState(current.lifecycle)) {
    reject(
      request,
      "invalid-state",
      `run ${request.target.runId} is ${current.lifecycle.state}; only a terminal run can be retried`,
    );
  }
  const descriptor = storedRunDescriptor(dependencies, request, current);
  requireDescriptorMatchesEnvelope(request, descriptor, current);
  if (descriptor.enqueue === "reject-active") {
    const active = activeRunsForItem(repositories, current.envelope.workflow, current.envelope.itemId);
    if (active.length > 0) {
      reject(
        request,
        "policy-refused",
        `${current.envelope.workflow} item ${current.envelope.itemId} already has an active run `
        + `(${active[0].envelope.traceId}); it must settle before a retry starts`,
      );
    }
  }
  refuseSupersededLookupRetry(repositories, request, current);
  return { current, filingAncestors, descriptor };
}

function verifyRetryParent(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories,
  { current, filingAncestors, descriptor }: ReturnType<typeof retrySource>) {
  if (current.envelope.parent !== undefined && filingAncestors === undefined) {
    const parent = repositories.runs.get(current.envelope.parent.runId);
    const parentDescriptor = parent === undefined ? undefined : storedRunDescriptors(dependencies).resolve(parent.envelope.workflow);
    const authorization = parent === undefined || parentDescriptor === undefined ? undefined : authorizeWorkflowDelegationRefresh(parentDescriptor, parent);
    if (parent !== undefined && parent.lifecycle.state === "terminal" && authorization !== undefined
      && workflowDelegationAccounting(authorization, parent) !== undefined) {
      assertDelegationRetryUnwritten(repositories, current, descriptor);
      if (dependencies.ensureReceipt === undefined) throw new RunContinuationRefusedError("delegation-accounting-receipt-service-unavailable");
      dependencies.ensureReceipt(parent.envelope.runId);
    }
  }
}

export function executeRetry(
  dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: RunBasicCommand,
  _now: string,
): CommandApplication {
  const source = retrySource(dependencies, repositories, request);
  const { current, descriptor } = source;
  const planning = workflowPlanning(descriptor);
  const value = current.input.parsed?.value;
  if (value === undefined) throw new Error("retry source lacks canonical input");
  const relatedRunChanges: RelatedRunChange[] = [];
  let record: RunRecord;
  let children: readonly RunRecord[] = [];
  try {
    verifyRetryParent(dependencies, repositories, source);
    record = lifecycleRun(request, dependencies.lifecycle.retry({
      commandId: lifecycleCommandId("operator-retry", request.commandId),
      runId: current.envelope.runId, expectedVersion: request.target.expectedVersion,
      runtimeConfig: selectRunRuntime(repositories), appVersion: dependencies.appVersion,
      sourceCommandId: request.commandId,
    }, descriptor, { ...protectedSubjectDisplay(retainedRunProtectedBindings(current), () => ({ title: planning.title(value), subtitle: planning.subtitle(value) })), actorId: request.requestedBy }), relatedRunChanges);
    if (current.envelope.parent !== undefined) children = dependencies.lifecycle.continueDelegations(record, request.commandId, relatedRunChanges);
  } catch (error) {
    if (current.envelope.parent !== undefined && (error instanceof RerunRefusedError || error instanceof RunContinuationRefusedError))
      reject(request, "RUN_CONTINUATION_REFUSED", ERROR_CATALOG.RUN_CONTINUATION_REFUSED.text);
    throw error;
  }
  return recoveryApplication(request, repositories, { record, original: current, children, related: relatedRunChanges });
}

function recoveryApplication(request: CommandRequest, repositories: AuthorityRepositories,
  { record, original, children, related }: { record: RunRecord; original: RunRecord; children: readonly RunRecord[]; related: readonly RelatedRunChange[] }) {
  const targets = new Map([record, original, ...children].map(run => [run.envelope.runId,runTarget(run.envelope.runId)]));
  const changes = new Map<string, VersionChange>();
  for (const run of [record, ...children]) {
    const current = repositories.runs.get(run.envelope.runId);
    if (current === undefined) throw new Error("delegation-recovery-result-unavailable");
    changes.set(run.envelope.runId,{ target: runTarget(run.envelope.runId), before: 0, after: current.version });
  }
  for (const change of related) {
    targets.set(change.runId,runTarget(change.runId));
    const previous = changes.get(change.runId);
    changes.set(change.runId,{ target: runTarget(change.runId), before: previous?.before ?? change.before, after: change.after });
  }
  return applied(request,[...targets.values()],[...changes.values()]);
}

interface CancelTarget {
  readonly run: RunRecord;
  readonly dependencyId?: string;
}

function directSaveCancel(repositories: AuthorityRepositories, request: RunBasicCommand, run: RunRecord): boolean {
  return request.type === "cancel" && request.target.runId === run.envelope.runId && canCancelWaitingSave(repositories, run);
}

function refuseCancelOverUnresolvedWrite(repositories: AuthorityRepositories, request: RunBasicCommand,
  targets: readonly CancelTarget[], finishFencedWrite: boolean): void {
  for (const target of targets) {
    const runId = target.run.envelope.runId;
    if (hasUnreadableEnding(repositories, target.run)) reject(request, "RUN_CANCEL_SAVE_UNRESOLVED", ERROR_CATALOG.RUN_CANCEL_SAVE_UNRESOLVED.text);
    if (directSaveCancel(repositories, request, target.run)) continue;
    for (const intent of repositories.writeIntents.listByRun(runId)) {
      if (intent.status !== "attempting" && intent.status !== "parked") continue;
      if (finishFencedWrite && intent.status === "attempting" && runClaim(target.run) !== undefined) continue;
      if (finishFencedWrite && actsOnNotSaved(repositories, target.run, intent)) continue;
      if (linkedFailure(repositories, intent) !== undefined) {
        reject(request, "RUN_CANCEL_SAVE_UNRESOLVED", ERROR_CATALOG.RUN_CANCEL_SAVE_UNRESOLVED.text);
      }
      if (holdsWriteAnswer(repositories, target.run)) reject(request, "invalid-state", SAVE_ANSWER_HOLD);
      const scope = runId === request.target.runId
        ? `run ${runId}`
        : `run ${runId}, a cascade-cancelled member of ${request.target.runId},`;
      reject(
        request,
        "invalid-state",
        `${scope} holds ${intent.system} write intent ${intent.writeIntentId} at generation `
        + `${String(intent.generation)}, which is ${intent.status}: a real HR transaction was fenced and `
        + "nobody has said whether it landed. Cancelling would settle the run terminal and take both of "
        + "ref write-safety §4.1's typed resolutions off the surface with it, so nothing was cancelled. Record the "
        + "write present or absent first, then cancel.",
      );
    }
  }
}

function cancellationTree(repositories: AuthorityRepositories, request: RunBasicCommand, current: RunRecord) {
  const targets: CancelTarget[] = [{ run: current }];
  const dependencyIds: string[] = [];
  const visited = new Set<string>([current.envelope.runId]);
  const walk = (parent: RunRecord): void => {
    const groups = retainedDelegationManifests(repositories,parent.envelope.runId).map(manifest => ({ manifest, group: { children: repositories.dependencies.members(manifest.manifestId) } }));
    const currentIds = new Set(currentDelegationManifests(repositories,parent.envelope.runId).map(manifest => String(manifest.manifestId)));
    for (const child of repositories.runs.listChildren(parent.envelope.runId)) {
      const childRunId = child.envelope.runId;
      if (visited.has(childRunId)) {
        throw new Error(`run ${childRunId} appears twice in the dependency tree under ${request.target.runId}`);
      }
      visited.add(childRunId);
      const selected = selectDelegationGroupForChild(groups,currentIds,childRunId);
      const edge = selected?.group.children.find(member => member.history.includes(childRunId))?.dependency;
      if (edge === undefined) throw new Error(`run ${childRunId} is a child of ${parent.envelope.runId} but has no dependency edge in authority; the tree is inconsistent, so no target was cancelled`);
      if (edge.policy.cascadeCancel !== "cascade") continue;
      dependencyIds.push(edge.dependencyId);
      if (!isTerminalRunState(child.lifecycle)) targets.push({ run: child, dependencyId: edge.dependencyId });
      walk(child);
    }
  };
  walk(current);
  return { targets, dependencyIds };
}

export function executeCancel(
  dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: RunBasicCommand,
  { now, finishFencedWrite }: { now: string; finishFencedWrite: boolean },
): CommandApplication {
  const current = requireRun(repositories, request, request.target.runId);
  if (current.version !== request.target.expectedVersion) {
    conflict(
      request,
      current.version,
      `run ${request.target.runId} is at version ${String(current.version)}, not `
      + `${String(request.target.expectedVersion)}; refresh before cancelling a tree`,
    );
  }
  if (isTerminalRunState(current.lifecycle)) {
    reject(request, "invalid-state", `run ${request.target.runId} is already terminal; there is nothing to cancel`);
  }

  const { targets, dependencyIds } = cancellationTree(repositories, request, current);
  for (const { run } of targets) {
    if (runClaim(run) !== undefined) requireStoredRunWorkflow(dependencies, request, run);
  }
  refuseCancelOverUnresolvedWrite(repositories, request, targets, finishFencedWrite);

  const affectedTargets: TargetReference[] = [];
  const versionChanges: VersionChange[] = [];
  for (const target of [...targets].reverse()) {
    const outcome = dependencies.lifecycle.transition({
      commandId: lifecycleCommandId("operator-cancel", { commandId: request.commandId, runId: target.run.envelope.runId }),
      runId: target.run.envelope.runId,
      expectedVersion: target.run.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now },
      cancellationSource: { commandId: request.commandId, rootRunId: request.target.runId },
    });
    const cancelled = lifecycleRun(request, outcome);
    affectedTargets.push(runTarget(target.run.envelope.runId));
    versionChanges.push({
      target: runTarget(target.run.envelope.runId),
      before: target.run.version,
      after: cancelled.version,
    });
  }
  return applied(request, affectedTargets, versionChanges, { affectedDependencyIds: dependencyIds });
}

export function executeDelete(
  dependencies: CommandKernelDependencies,
  repositories: AuthorityRepositories,
  request: RunDeleteCommand,
  _now: string,
): CommandApplication {
  const current = requireRun(repositories, request, request.target.runId);
  if (current.version !== request.target.expectedVersion) {
    conflict(
      request,
      current.version,
      `run ${request.target.runId} is at version ${String(current.version)}, not `
      + `${String(request.target.expectedVersion)}; refresh before deleting it`,
    );
  }
  if (!isTerminalRunState(current.lifecycle)) {
    reject(
      request,
      "invalid-state",
      `run ${request.target.runId} is ${current.lifecycle.state}; only a terminal run can be deleted — cancel it first`,
    );
  }
  if (current.envelope.parent !== undefined) {
    reject(
      request,
      "invalid-state",
      `run ${request.target.runId} is a delegated member of run ${current.envelope.parent.runId}; delete the group`,
    );
  }
  const order = deleteTreeOrder(repositories, request, current);
  const outcome = dependencies.lifecycle.delete({ commandId: lifecycleCommandId("operator-delete", request.commandId),
    runId: current.envelope.runId, expectedVersion: request.target.expectedVersion });
  if (outcome.state === "refused") lifecycleRefusal(request, outcome.refusal);
  if (outcome.state !== "deleted" && outcome.state !== "applied-already") throw new Error(`delete: ${outcome.state}`);
  return applied(request, order.map((run) => runTarget(run.envelope.runId)), []);
}

function deleteTreeOrder(
  repositories: AuthorityRepositories,
  request: CommandRequest,
  root: RunRecord,
): readonly RunRecord[] {
  const order: RunRecord[] = [];
  const visited = new Set<string>([root.envelope.runId]);
  const walk = (parent: RunRecord): void => {
    const edges = repositories.dependencies.listByParentRun(parent.envelope.runId);
    for (const child of repositories.runs.listChildren(parent.envelope.runId)) {
      const childRunId = child.envelope.runId;
      if (visited.has(childRunId)) {
        throw new Error(`run ${childRunId} appears twice in the dependency tree under ${root.envelope.runId}`);
      }
      visited.add(childRunId);
      if (!edges.some(candidate => candidate.childRunId === childRunId)) {
        repositories.dependencies.lifecycleEdgeForChild(parent.envelope.runId, childRunId);
      }
      if (!isTerminalRunState(child.lifecycle)) {
        reject(
          request,
          "invalid-state",
          `run ${root.envelope.runId} has a delegated child ${childRunId} that is ${child.lifecycle.state}; `
          + "every member must be terminal before the tree can be deleted",
        );
      }
      walk(child);
      order.push(child);
    }
  };
  walk(root);
  order.push(root);
  return order;
}

export function executeBump(
  dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: RunBasicCommand,
  _now: string,
): CommandApplication {
  const current = requireRun(repositories, request, request.target.runId);

  if (current.version !== request.target.expectedVersion) {
    conflict(
      request,
      current.version,
      `run ${request.target.runId} is at version ${String(current.version)}, not `
      + `${String(request.target.expectedVersion)}; refresh before bumping it`,
    );
  }
  requireStoredRunWorkflow(dependencies, request, current);
  if (current.lifecycle.state !== "queued") {
    reject(
      request,
      "invalid-state",
      `run ${request.target.runId} is ${current.lifecycle.state}; the scheduler supports no cooperative yield, `
      + "so only a queued run's claim order can be bumped",
    );
  }
  if (current.envelope.priority === "interactive") {
    return applied(request, [runTarget(request.target.runId)], []);
  }
  const outcome = dependencies.lifecycle.transition({
    commandId: lifecycleCommandId("operator-bump", request.commandId),
    priority: "interactive",
    runId: request.target.runId,
    expectedVersion: request.target.expectedVersion,
  });
  lifecycleRun(request, outcome);
  return applied(request, [runTarget(request.target.runId)], [{
    target: runTarget(request.target.runId),
    before: current.version,
    after: current.version + 1,
  }]);
}

export function executePauseResume(
  dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: RunBasicCommand,
): CommandApplication {
  const current = requireRun(repositories, request, request.target.runId);
  if (current.version !== request.target.expectedVersion) conflict(request, current.version, "run version changed");
  requireStoredRunWorkflow(dependencies, request, current);
  const isResume = request.type === "resume";
  if (isResume) requireReadableEnding(repositories, request, current);
  const resumeEvidence = isResume ? captureDelegationResume(repositories, current.envelope.runId) : [];
  if (resumeEvidence === undefined) {
    reject(request, "RUN_RESUME_AWAITS_RETRIED_MEMBERS", ERROR_CATALOG.RUN_RESUME_AWAITS_RETRIED_MEMBERS.text);
  }
  const next = lifecycleRun(request, dependencies.lifecycle[isResume ? "resumePaused" : "pause"]({
    commandId: isResume ? delegationResumeCommandId(request.commandId, resumeEvidence) : lifecycleCommandId("operator-pause", request.commandId),
    ...request.target,
  }));
  const descendants = isResume && current.envelope.parent === undefined && current.pause !== undefined
    && repositories.commands.parentId(request.commandId) === null && !request.source.startsWith("assistant")
    && repositories.assistantAuthorization.actionByCommand(request.commandId) === undefined
    ? resumeDelegatedDescendants(dependencies, repositories, request, { parentRunId: next.envelope.runId, rootPauseId: current.pause.commandId }) : [];
  const changes = [{ target: runTarget(next.envelope.runId), before: current.version, after: next.version }, ...descendants];
  return applied(request, changes.map(change => change.target), changes);
}

export function workerPauseCommandId(workerId: string, run: Pick<RunRecord, "envelope" | "claimGeneration">): string {
  return lifecycleCommandId("worker-pause", { workerId, runId: run.envelope.runId, claimGeneration: run.claimGeneration });
}

function resumeDelegatedDescendants(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: CommandRequest, tree: Readonly<{ parentRunId: string; rootPauseId: string }>): VersionChange[] {
  const { parentRunId, rootPauseId } = tree;
  return repositories.runs.listChildren(parentRunId).flatMap(child => {
    const { envelope: { runId }, lifecycle, cancelRequested, pause, version } = child;
    repositories.dependencies.lifecycleEdgeForChild(parentRunId, runId);
    const resumable = pause?.commandId === descendantPauseCommandId(rootPauseId, runId) && lifecycle.state !== "terminal" && lifecycle.state !== "parked-write" && cancelRequested !== true
      && !repositories.commands.listRunPauses(runId).some(source => lifecycleCommandId("operator-pause", source.commandId) === pause.commandId)
      && !repositories.workerSlots.list().some(slot => workerPauseCommandId(slot.workerId, child) === pause.commandId)
      && !hasUnreadableEnding(repositories, child) && !holdsWriteAnswer(repositories, child) && captureDelegationResume(repositories, runId)?.length === 0;
    const resumed = resumable ? [{ target: runTarget(runId), before: version, after: lifecycleRun(request, dependencies.lifecycle.resumePaused({
      commandId: lifecycleCommandId("delegated-resume", { commandId: request.commandId, runId }), runId, expectedVersion: version })).version }] : [];
    return [...resumed, ...resumeDelegatedDescendants(dependencies, repositories, request, { parentRunId: runId, rootPauseId })];
  });
}

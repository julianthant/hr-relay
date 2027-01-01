import { authorizeLaunchRetry } from "../start/recovery-plan.js";
import { selectNewRunIdentity } from "../settings/run-settings.js";
import { workflowPreflightScope } from "../start/preflight-scope.js";
import { launchRefusal } from "../start/launch-modes.js";
import { stopPauseCommandId } from "../../../rules/commands/lifecycle-command-id.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import { runTarget, type VersionChange } from "../lifecycle/run-fan-out.js";
import { applied } from "./command-application.js";
import type { RunExistence, RunRecordRefusal } from "../../../models/config/authority.js";
import { UNAVAILABLE_WORKFLOW_LABEL } from "../../../models/dashboard/projection.js";
import { isTerminalRunState, type RunRecord } from "../../../models/run/record.js";
import type { StartPlanRecord } from "../../../models/run/start-plan.js";
import { unreadableSaveMessage } from "../../../models/runtime/dashboard-control.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { withCanonicalRunCommandScope } from "../../storage/sqlite/command-record-row.js";
import { hasUnreadableEnding } from "../../storage/sqlite/write-answer-authority.js";
import { readOcrSnapshotsAuthority, readOcrReviewAuthority, ocrReviewDescriptor } from "../lifecycle/ocr-review-authority.js";
import { lifecycleCommandId, type RelatedRunChange, type RunMutationOutcome } from "../lifecycle/run-record-service.js";
import type { CommandKernelDependencies } from "./command-kernel.js";
import type { RunBasicCommand } from "./run-lifecycle-commands.js";
import { conflict, reject } from "./command-refusal.js";
import { matchesRegisteredWorkflow } from "../workbook-sources.js";

export interface WorkflowDescriptorResolver {
  resolve(workflowId: string): AnyWorkflowDescriptor | undefined;
}

export type RunCommand = Extract<CommandRequest, { family: "run" }>;

function requireWorkflowDescriptor(resolver: WorkflowDescriptorResolver, request: CommandRequest, workflowId: string): AnyWorkflowDescriptor {
  const descriptor = resolver.resolve(workflowId);
  if (descriptor === undefined) {
    reject(request, "target-not-found", `workflow ${workflowId} is not registered in this build`);
  }
  return descriptor;
}

export function resolveDescriptorOrReject(dependencies: CommandKernelDependencies, request: CommandRequest, workflowId: string): AnyWorkflowDescriptor {
  const resolver = request.family === "gate" ? dependencies.readableDescriptors ?? dependencies.descriptors : dependencies.descriptors;
  return requireWorkflowDescriptor(resolver, request, workflowId);
}

export function requireLaunchMode(request: CommandRequest, descriptor: AnyWorkflowDescriptor, plan: StartPlanRecord, reader: CommandKernelDependencies["inquiryReceipt"]): void {
  const reason = launchRefusal(descriptor, plan.dryRun, { reader, inputs: () => plan.planned.map(entry => entry.input.value) });
  if (reason !== undefined) reject(request, "policy-refused", reason);
}

export function launchRetryPreparation(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: RunBasicCommand) {
  return withCanonicalRunCommandScope(repositories, request,
    () => ({ scope: failedLaunchRetryScope(dependencies, repositories, request), needsOcr: false }));
}

function failedLaunchRetryScope(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories, request: RunBasicCommand) {
  const run = requireRun(repositories, request, request.target.runId);
  if (run.lifecycle.state !== "terminal" || run.lifecycle.launchFailure === undefined) return undefined;
  if (run.version !== request.target.expectedVersion) conflict(request, run.version, "run version changed");
  const descriptor = requireStoredRunWorkflow(dependencies, request, run);
  requireDescriptorMatchesEnvelope(request, descriptor, run);
  const commandId = lifecycleCommandId("operator-retry", request.commandId);
  if (!authorizeLaunchRetry(repositories, run, descriptor, { commandId, sourceCommandId: request.commandId })) {
    reject(request, "policy-refused", "run policy refuses this operation");
  }
  const value = run.input.parsed?.value;
  if (value === undefined) throw new Error("retry source lacks canonical input");
  const message = launchRefusal(descriptor, run.envelope.dryRun, { reader: dependencies.inquiryReceipt, inputs: [value] });
  if (message !== undefined) reject(request, "policy-refused", message);
  return workflowPreflightScope(descriptor, selectNewRunIdentity(repositories, run.envelope));
}

export function requireStoredRunWorkflow(dependencies: CommandKernelDependencies, request: CommandRequest, run: RunRecord): AnyWorkflowDescriptor {
  return requireWorkflowDescriptor(dependencies.readableDescriptors ?? dependencies.descriptors, request, run.envelope.workflow);
}

export function requireOcrReviewDescriptor(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories,
  request: CommandRequest, run: RunRecord): AnyWorkflowDescriptor {
  const resolver = dependencies.readableDescriptors ?? dependencies.descriptors;
  const descriptor = ocrReviewDescriptor(repositories, run, id => resolver.resolve(id));
  if (descriptor === undefined) reject(request, "target-not-found", UNAVAILABLE_WORKFLOW_LABEL);
  return descriptor;
}

export function requireDescriptorMatchesEnvelope(
  request: CommandRequest,
  descriptor: AnyWorkflowDescriptor,
  run: RunRecord,
): void {
  if (descriptor.version !== run.envelope.descriptorVersion
    || descriptor.contractFingerprint !== run.envelope.contractFingerprint) {
    reject(
      request,
      "schema-mismatch",
      `run ${run.envelope.runId} was enqueued under ${run.envelope.workflow} v${String(run.envelope.descriptorVersion)} `
      + `(${run.envelope.contractFingerprint.slice(0, 12)}…) but the registered descriptor is `
      + `v${String(descriptor.version)} (${descriptor.contractFingerprint.slice(0, 12)}…); re-plan instead of acting on a drifted contract`,
    );
  }
}

export function requireStoredRunContract(dependencies: CommandKernelDependencies, request: CommandRequest, run: RunRecord): void {
  const descriptor = requireStoredRunWorkflow(dependencies, request, run);
  if (!matchesRegisteredWorkflow(run, descriptor)) reject(request, "schema-mismatch", ERROR_CATALOG.WORKBOOK_RUN_OUTDATED.text);
}

export function requireReadableEnding(repositories: AuthorityRepositories, request: CommandRequest, run: RunRecord): void {
  const { runId } = run.envelope;
  if (hasUnreadableEnding(repositories, run)) reject(request, "invalid-state", unreadableSaveMessage("resume the run", runId));
}

export function requireRun(
  repositories: AuthorityRepositories,
  request: CommandRequest,
  runId: string,
): RunRecord {
  if (repositories.deletedRuns.get(runId) !== undefined) reject(request, "target-deleted", "run was deleted");
  const run = repositories.runs.get(runId);
  if (run === undefined) reject(request, "target-not-found", `run ${runId} does not exist`);
  return run;
}

export function refuseRunAfterPlan(repositories: AuthorityRepositories, request: CommandRequest, plan: StartPlanRecord): void {
  const plannedAt = Date.parse(plan.plannedAt);
  const ranSince = plan.planned.some(entry => repositories.runs.listByItem({ workflow: plan.workflowId, itemId: entry.itemId })
    .some(run => isTerminalRunState(run.lifecycle) && Date.parse(run.createdAt) > plannedAt));
  if (ranSince) reject(request, "RUN_START_ITEM_RAN_AGAIN", ERROR_CATALOG.RUN_START_ITEM_RAN_AGAIN.text);
}

export function lifecycleRefusal(request: CommandRequest, refusal: RunRecordRefusal): never {
  switch (refusal.reason) {
    case "conflict": return conflict(request, refusal.currentVersion, "run version changed");
    case "schema-mismatch": return reject(request, "schema-mismatch", "run schema changed");
    case "source-deleted": case "tombstoned": return reject(request, "target-deleted", "run was deleted");
    case "policy-refused": return reject(request, "policy-refused", refusal.message ?? "run policy refuses this operation");
    case "shared-checkpoint": return reject(request, "policy-refused", "This run owns a checkpoint still referenced by retained evidence.");
    case "unresolved-write": return reject(request, "RUN_DELETE_SAVE_UNRESOLVED", ERROR_CATALOG.RUN_DELETE_SAVE_UNRESOLVED.text);
    case "runtime-stale": return reject(request, "schema-mismatch", "runtime configuration changed");
    case "workflow-unregistered": return reject(request, "target-not-found", "workflow is not registered");
    case "illegal-transition": return reject(request, "invalid-state", refusal.message);
    default: return refuseLifecycleState(request, refusal);
  }
}

function refuseLifecycleState(request: CommandRequest, refusal: RunRecordRefusal): never {
  switch (refusal.reason) {
    case "owned-by-worker": case "invalid-state": case "not-terminal":
    case "already-archived": case "is-member": case "tree-non-terminal": case "use-archive-door":
      return reject(request, "invalid-state", `run lifecycle refused: ${refusal.reason}`);
    default: throw new Error(`unexpected operator lifecycle refusal: ${refusal.reason}`);
  }
}

export function lifecycleRun(request: CommandRequest, outcome: RunMutationOutcome | RunExistence, relatedRunChanges?: RelatedRunChange[]): RunRecord {
  if (outcome.state === "refused") lifecycleRefusal(request, outcome.refusal);
  if (outcome.state === "deleted") reject(request, "target-deleted", "run was deleted");
  if (outcome.state === "absent") reject(request, "target-not-found", "run does not exist");
  if ((outcome.state === "applied" || outcome.state === "applied-already") && "run" in outcome) {
    relatedRunChanges?.push(...outcome.relatedRunChanges ?? []);
    return outcome.run;
  }
  throw new Error(`unexpected operator lifecycle result: ${outcome.state}`);
}

function applicationPauseCommandId(repositories: AuthorityRepositories, request: CommandRequest, run: RunRecord): string {
  return stopPauseCommandId(root => lifecycleCommandId("application-pause", { commandId: request.commandId, runId: root }), run, runId => repositories.runs.get(runId));
}

export function pauseApplication(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories,
  request: Extract<CommandRequest, { family: "application" }>) {
  if (request.type === "pause-all-and-quit" && dependencies.applicationQuitAvailable !== true) reject(request, "capability-unavailable", "Application quit host is unavailable.");
  if (request.requestedBy !== "local-operator" || request.source !== "dashboard") reject(request, "policy-refused", "Application commands require the dashboard operator.");
  if (repositories.runtimeConfig.get()?.generation !== request.target.runtimeGeneration) reject(request, "runtime-stale", "Application runtime changed.");
  const active = repositories.runs.listNonTerminal();
  const targets = new Map(request.payload.targets.map(target => [target.runId, target.expectedVersion]));
  if (targets.size !== request.payload.targets.length
    || active.length !== request.payload.targets.length
    || active.some(run => targets.get(run.envelope.runId) !== run.version)) {
    reject(request, "policy-refused", "Active run membership changed; reload before pausing all.");
  }
  const changes: VersionChange[] = [];
  for (const run of active) {
    if (run.lifecycle.state === "parked-write") continue;
    requireStoredRunWorkflow(dependencies, request, run);
    const next = lifecycleRun(request, dependencies.lifecycle.pause({
      commandId: applicationPauseCommandId(repositories, request, run),
      runId: run.envelope.runId, expectedVersion: run.version, ...(request.type === "pause-all-and-quit" ? { origin: "shutdown" } : {}),
    }));
    changes.push({ target: runTarget(run.envelope.runId), before: run.version, after: next.version });
  }
  return applied(request, [{ family: "application", runtimeGeneration: request.target.runtimeGeneration }], changes);
}

export const reviewRefusalText = ERROR_CATALOG.OCR_REVIEW_REFUSED.text;

export function editableReview(dependencies: CommandKernelDependencies, repositories: AuthorityRepositories,
  request: Extract<CommandRequest, { family: "ocr-review" }>) {
  const current = readOcrReviewAuthority(repositories, dependencies.lifecycle, request.target.runId);
  if (current === undefined) reject(request, "invalid-state", ERROR_CATALOG.OCR_REVIEW_REFUSED.text);
  const descriptor = requireOcrReviewDescriptor(dependencies, repositories, request, current.run);
  requireDescriptorMatchesEnvelope(request, descriptor, current.run);
  if (readOcrSnapshotsAuthority(repositories, current).length > 0) throw new OcrReviewRefusedError();
  return current;
}

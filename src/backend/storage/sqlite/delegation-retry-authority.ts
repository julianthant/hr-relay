import { assertDelegationRefreshEligible, delegationAccountingGateScopeAvailable } from "./delegation-refresh.js";
import { readRunCheckpoint, RunContinuationRefusedError, validateRunContinuation } from "./run-continuation.js";
import { authorizeWorkflowDelegationRefresh, workflowDelegationAccounting, descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { deriveIdempotencyKeyDigest, IdempotencyKeySchema } from "../../../rules/write-safety/write-safety.js";
import { BrowserSystemIdSchema } from "../../../rules/identity/ids.js";
import type { z } from "zod";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { canTransitionMemberDependency } from "./member-dependency-transitions.js";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import { terminalEvidenceResult, delegationDependencyRecord, type RunResultRecord } from "../../../models/run/result.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { canonicalJsonStringify, type JsonValue } from "../../../rules/validation/canonical-json.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { DelegationRetryRequestSchema } from "./delegation-contracts.js";
import type { AuthorityRepositories } from "./authority-repositories.js";
import { CanonicalPauseRequestSchema } from "./run-store-contracts.js";
import { authorizeFinishedEmergencyContactFilingRetry, finishedEmergencyContactFilingAncestors } from "./emergency-contact-filing-retry.js";
import { authenticateDelegationGroup, readDelegationEvidence, currentDelegationManifests,
  allowsMultiChildStepOmissions, readDelegationScopeEvidence, delegationCancellationAvailability } from "./delegation-authority.js";
import { authenticateOperatorSource, childTerminalSettlement, readManualDelegationResume, authenticateContinuationRetryOwner } from "./delegation-retry-lineage.js";

export function authenticateDelegationRetryPause(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor,
  parent: RunRecord, admissionVersion: number): boolean {
  const pause = parent.pause;
  if (parent.lifecycle.state !== "running" || pause?.state !== "requested" || parent.version <= admissionVersion) return false;
  const authorization = authorizeWorkflowDelegationRefresh(descriptor, parent);
  const plan = authorization === undefined ? undefined : workflowDelegationAccounting(authorization, parent);
  if (plan === undefined) return false;
  const command = repositories.lifecycleJournal.getCommand(pause.commandId);
  const audit = repositories.lifecycleJournal.findAuditByCommand(pause.commandId);
  if (command === undefined || !("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== "pause"
    || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle"
    || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command))
    throw new RunContinuationRefusedError("delegation-retry-pause-authority-unavailable");
  const request = CanonicalPauseRequestSchema.parse(command.request);
  if (request.runId !== parent.envelope.runId || request.expectedVersion < admissionVersion
    || audit.result.kind !== "run" || audit.result.runId !== parent.envelope.runId
    || audit.result.appliedVersion !== request.expectedVersion + 1 || audit.result.appliedVersion > parent.version)
    throw new RunContinuationRefusedError("delegation-retry-pause-binding-mismatch");
  return repositories.dependencies.groups(parent.envelope.runId).some(({ group }) => group.invocation.nodeId === plan.joinNodeId
    && group.children.some(member => member.attempt === "retry" && member.history.slice(0, -1).some(previousRunId => {
      const holdId = lifecycleCommandId("delegation-manual-pause", lifecycleCommandId("delegation-retry", {
        dependencyId: member.dependency.dependencyId, previousRunId,
      }));
      return pause.commandId === holdId || retryHoldKeptPause(repositories, parent, holdId, admissionVersion);
    })));
}

function retryHoldKeptPause(repositories: AuthorityRepositories, parent: RunRecord, holdId: string, admissionVersion: number): boolean {
  const command = repositories.lifecycleJournal.getCommand(holdId);
  if (command === undefined) return false;
  const audit = repositories.lifecycleJournal.findAuditByCommand(holdId);
  if (!("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== "pause"
    || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle"
    || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command))
    throw new RunContinuationRefusedError("delegation-retry-pause-authority-unavailable");
  const request = CanonicalPauseRequestSchema.parse(command.request);
  return request.runId === parent.envelope.runId && request.expectedVersion >= admissionVersion
    && audit.result.kind === "run" && audit.result.runId === parent.envelope.runId
    && audit.result.appliedVersion === request.expectedVersion && audit.result.appliedVersion <= parent.version;
}

export function delegationAccountingExecution(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor, parent: RunRecord) {
  const retainedGroups = repositories.dependencies.groups(parent.envelope.runId);
  if (!retainedGroups.some(({ group }) => group.children.some(member => member.attempt === "retry"))) return;
  const authorization = authorizeWorkflowDelegationRefresh(descriptor, parent);
  const plan = authorization === undefined ? undefined : workflowDelegationAccounting(authorization, parent);
  if (plan === undefined) return;
  const groups = retainedGroups.filter(({ group }) => group.invocation.nodeId === plan.joinNodeId);
  if (!groups.some(({ group }) => group.children.some(member => member.attempt === "retry"))) return;
  if (groups.length !== 1 || !delegationAccountingGateScopeAvailable(repositories, parent, plan) || parent.envelope.injected !== undefined
    || (groups.some(({ group }) => group.children.length > 1)
      && !allowsMultiChildStepOmissions(descriptor, plan.target, parent.envelope.stepOmissions)))
    throw new RunContinuationRefusedError("delegation-accounting-scope-unavailable");
  const retainedScope = groups.flatMap(({ group }) => readDelegationScopeEvidence(repositories, parent, group.invocation.scopeEvidence));
  const snapshot = () => {
    const current = repositories.runs.get(parent.envelope.runId);
    const captured = runClaim(parent), held = current === undefined ? undefined : runClaim(current);
    if (current === undefined || captured === undefined || held === undefined
      || held.workerId !== captured.workerId || held.claimGeneration !== captured.claimGeneration
      || canonicalJsonStringify(current.envelope) !== canonicalJsonStringify(parent.envelope)
      || canonicalJsonStringify(current.input) !== canonicalJsonStringify(parent.input))
      throw new RunContinuationRefusedError("delegation-accounting-owner-changed");
    const resumed = readManualDelegationResume(repositories, current);
    if (resumed === undefined) throw new RunContinuationRefusedError("delegation-accounting-resume-unavailable");
    const evidence = readDelegationEvidence(repositories, current.envelope.runId, plan.joinNodeId);
    if (evidence.state !== "delegation-resolved") throw new RunContinuationRefusedError("delegation-accounting-members-unsettled");
    return canonicalJsonStringify({ resumed, evidence });
  };
  const original = snapshot();
  return { plan, assertCurrent() {
    if (snapshot() !== original) throw new RunContinuationRefusedError("delegation-accounting-members-changed");
  }, assertRetained(record: RunCheckpointRecord) {
    const retained = retainedScope.find(entry => entry.nodeId === record.nodeId);
    if (retained === undefined || !("checkpoint" in retained) || retained.checkpoint === undefined)
      throw new RunContinuationRefusedError("delegation-accounting-upstream-checkpoint-unavailable");
    if (canonicalJsonStringify(record.output) !== canonicalJsonStringify(retained.checkpoint.output))
      throw new RunContinuationRefusedError("delegation-accounting-upstream-checkpoint-changed");
  } };
}

export function assertDelegationRetryUnwritten(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor): void {
  const refusal = delegationRetryWriteRefusal(repositories, run, descriptor);
  if (refusal !== undefined) throw new RunContinuationRefusedError(refusal);
}

export function delegationRetryWriteRefusal(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor): string | undefined {
  if (run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "failed"
    || run.envelope.contractFingerprint !== descriptor.contractFingerprint) return "delegation-accounting-child-ineligible";
  const attempts = [...repositories.runs.listByItem({ workflow: run.envelope.workflow, itemId: run.envelope.itemId }),
    ...validateRunContinuation(repositories, run.envelope)];
  const intents = attempts.flatMap(attempt => repositories.writeIntents.listByRun(attempt.envelope.runId));
  if (intents.some(intent => intent.status !== "retryable")) return "delegation-accounting-save-already-issued";
  const transactions = descriptorRuntimeNodes(descriptor).filter(node => node.kind === "transaction");
  if (repositories.runCheckpoints.listByItem(run.envelope.workflow, run.envelope.itemId)
    .some(checkpoint => transactions.some(node => node.id === checkpoint.nodeId))) return "delegation-accounting-write-checkpoint-present";
  for (const node of transactions) {
    const outputs: Record<string, JsonValue> = {};
    for (const id of node.dependsOn) {
      const record = readRunCheckpoint(repositories, run.envelope, id, true);
      if (record !== undefined) outputs[id] = record.output.value;
    }
    if (node.dependsOn.some(id => !Object.hasOwn(outputs, id))) continue;
    const mapped = node.commit.uses.input.parse(node.commit.bind({ input: run.input.parsed.value, outputs,
      protectedInputBindings: retainedRunProtectedBindings(run) }));
    const system = BrowserSystemIdSchema.parse(node.commit.uses.id.split("/")[0]);
    const key = IdempotencyKeySchema.parse(Reflect.apply(node.commit.uses.writeSafety.idempotency.key, undefined, [mapped]));
    if (repositories.writeIntents.listByBusinessKey(system, deriveIdempotencyKeyDigest(system, key))
      .some(intent => intent.status !== "retryable")) return "delegation-accounting-natural-key-settled-or-unknown";
  }
}

type RetryRequest = Readonly<{
  commandId: string;
  sourceCommandId?: string;
  continuationOwner?: z.infer<typeof DelegationRetryRequestSchema>["continuationOwner"];
  refreshAuthorization?: object;
  replacementRunId?: string;
}>;

export function rosterRetrySource(run: RunRecord, operation: string): boolean {
  return operation === "retry" && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed"
    && run.envelope.workflow === "process-eid-row" && !run.envelope.dryRun;
}

export function prepareDelegationRetry(repositories: AuthorityRepositories, run: RunRecord, request: RetryRequest) {
  const parent = run.envelope.parent === undefined ? undefined : repositories.runs.get(run.envelope.parent.runId);
  const source = request.sourceCommandId === undefined ? undefined : repositories.commands.get(request.sourceCommandId);
  const continued = request.continuationOwner === undefined || request.sourceCommandId === undefined ? undefined
    : authenticateContinuationRetryOwner(repositories, run, request.continuationOwner, request.sourceCommandId);
  if (parent === undefined || source === undefined
    || (continued === undefined && (source.family !== "run" || (source.type !== "retry" && source.type !== "recover-run")
      || source.target.runId !== run.envelope.runId || source.target.expectedVersion !== run.version
    || request.commandId !== lifecycleCommandId(source.type === "recover-run" ? "operator-recover-run" : "operator-retry", source.commandId)))
    || continued !== undefined && request.commandId !== lifecycleCommandId("continuation-child-retry", { ownerRunId: continued.current.envelope.runId, previousRunId: run.envelope.runId }))
    throw new Error("delegation-retry-source-unavailable");
  authenticateOperatorSource(repositories, source);
  const groups = currentDelegationManifests(repositories,parent.envelope.runId)
    .map(manifest => ({ manifest, ...authenticateDelegationGroup(repositories, manifest) }));
  const selected = groups.flatMap(group => group.children.filter(entry => entry.child.envelope.runId === run.envelope.runId).map(child => ({ group, child })));
  if (selected.length !== 1) throw new Error("delegation-retry-membership-unavailable");
  const selectedChild = selected[0], ancestors = finishedEmergencyContactFilingAncestors(repositories, run);
  const scope = ancestors !== undefined && (parent.lifecycle.state === "terminal" || ancestors.root.lifecycle.state === "terminal"
    || selectedChild.group.manifest.join === "all-settled")
    ? authorizeFinishedEmergencyContactFilingRetry(repositories, run, { source, continued, replacementRunId: request.replacementRunId }) : undefined;
  const accounting = request.refreshAuthorization === undefined ? undefined : workflowDelegationAccounting(request.refreshAuthorization, parent);
  const accountingMember = accounting !== undefined && accounting.joinNodeId === selectedChild.group.invocation.nodeId;
  if (accountingMember && continued === undefined) {
    if (source.type !== "retry") throw new RunContinuationRefusedError("delegation-accounting-recovery-requires-member-retry");
    assertDelegationRetryUnwritten(repositories, run, accounting.target);
    if (parent.cancelRequested === true || parent.lifecycle.state === "terminal" && repositories.evidenceReceipts.findByRun(parent.envelope.runId) === undefined)
      throw new RunContinuationRefusedError("delegation-accounting-parent-receipt-unavailable");
  }
  if (scope === undefined && parent.cancelRequested === true && selectedChild.group.manifest.policy.cascadeCancel !== "independent")
    throw new Error("delegation-retry-source-unavailable");
  if (continued !== undefined && (parent.lifecycle.state !== "terminal" || !["failed", "interrupted"].includes(parent.lifecycle.outcome))) throw new Error("delegation-continuation-parent-ineligible");
  if (!accountingMember && parent.delegationRefresh?.phase === "settled" && parent.lifecycle.state !== "terminal"
    && parent.lifecycle.state !== "parked-gate" && parent.lifecycle.state !== "queued")
    throw new RunContinuationRefusedError("delegation-refresh-execution-in-progress");
  const refresh = scope === undefined && request.refreshAuthorization !== undefined && continued === undefined && selectedChild.group.manifest.join !== "none"
    && (!accountingMember || parent.lifecycle.state === "terminal" || parent.lifecycle.state === "parked-gate"
      || parent.lifecycle.state === "queued" && parent.delegationRefresh !== undefined);
  if (refresh) {
    if (parent.envelope.workflow === "process-eid" && !rosterRetrySource(run, source.type))
      throw new RunContinuationRefusedError("delegation-refresh-owner-ineligible");
    assertDelegationRefreshEligible(repositories, parent, request.refreshAuthorization, selectedChild.group.invocation.nodeId);
  }
  if (scope === undefined && continued === undefined && !refresh) assertDirectRetryParent(repositories, parent, selectedChild.group);
  const terminal = childTerminalSettlement(run, repositories);
  if (terminal === undefined || !canTransitionMemberDependency(selectedChild.child.dependency.state, "active") || selectedChild.child.dependency.state !== terminal.state
    || repositories.writeIntents.listByRun(run.envelope.runId).some(intent => intent.status === "attempting" || intent.status === "parked"))
    throw new Error("delegation-retry-terminal-proof-unavailable");
  return { ...selectedChild, parent, source, terminal, scope, ...(refresh ? { refreshAuthorization: request.refreshAuthorization } : {}),
    ...(accountingMember ? { accountingAuthorization: request.refreshAuthorization } : {}) };
}

function assertDirectRetryParent(repositories: AuthorityRepositories, parent: RunRecord,
  { manifest, invocation }: Pick<ReturnType<typeof authenticateDelegationGroup>, "invocation"> & {
    manifest: Parameters<typeof authenticateDelegationGroup>[1];
  }): void {
  if (parent.lifecycle.state !== "terminal") {
    if (parent.envelope.workflow === "process-eid" && parent.delegationRefresh !== undefined)
      throw new RunContinuationRefusedError("delegation-refresh-execution-in-progress");
    return;
  }
  const independentCancellation = parent.lifecycle.outcome === "cancelled" && manifest.policy.cascadeCancel === "independent"
    && delegationCancellationAvailability(repositories, parent.envelope.runId).state === "available";
  const result = repositories.runResults.get(parent.envelope.runId);
  if (independentCancellation) return;
  if (parent.lifecycle.outcome === "failed" && ["standalone-ocr", "ocr"].includes(parent.envelope.workflow)) {
    throw new RunContinuationRefusedError("delegation-retry-source-unavailable");
  }
  if (parent.lifecycle.outcome !== "done" || parent.completion?.kind !== "done"
    || manifest.join !== "none" || result === undefined || terminalEvidenceResult(result) !== undefined
    || result.resultDigest !== parent.completion.resultDigest) throw new Error("delegation-retry-source-unavailable");
  assertDirectRetryReceipt(repositories, parent, result, invocation);
}

function assertDirectRetryReceipt(repositories: AuthorityRepositories, parent: RunRecord, result: RunResultRecord,
  invocation: ReturnType<typeof authenticateDelegationGroup>["invocation"]): void {
  const receipt = result.dependencies.find(entry => entry.state === "delegation-resolved" && entry.invocationCommandId === invocation.commandId);
  if (receipt === undefined
    || canonicalJsonStringify(receipt) !== canonicalJsonStringify(delegationDependencyRecord(
      readDelegationEvidence(repositories, parent.envelope.runId, invocation.nodeId)))) {
    throw new Error("delegation-retry-source-unavailable");
  }
}

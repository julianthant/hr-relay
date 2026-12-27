import type { RunRecord } from "../../../models/run/record.js";
import { StandaloneOcrCanonicalInput } from "../../../models/workflows/standalone-ocr/input.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { RunRecordService } from "../lifecycle/run-record-service.js";
import { authenticateOcrOperator } from "../lifecycle/ocr-review-authority.js";
import { delegationRetryWriteRefusal, rosterRetrySource } from "../../storage/sqlite/delegation-retry-authority.js";
import { captureDelegationResume, childTerminalSettlement } from "../../storage/sqlite/delegation-retry-lineage.js";
import { authorizeFinishedEmergencyContactFilingRetry, finishedEmergencyContactFilingAncestors } from "../../storage/sqlite/emergency-contact-filing-retry.js";
import { delegationRefreshEligible } from "../../storage/sqlite/delegation-refresh.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { authorizeWorkflowDelegationRefresh, workflowDelegationAccounting } from "../../../workflow-kit/workflow.js";
import { standaloneOcrPageRoot, standaloneOcrRetryRefusal } from "../lifecycle/standalone-ocr-page-replay.js";
import { activeRunsForItem } from "../lifecycle/run-fan-out.js";

export function aggregateMemberRetryAvailable(repositories: AuthorityRepositories, reader: Pick<RunRecordService, "read">,
  run: RunRecord, resolve: (workflowId: string) => AnyWorkflowDescriptor | undefined): boolean {
  if (run.envelope.parent === undefined || run.lifecycle.state !== "terminal" || repositories.runs.admission().state !== "open") return false;
  if (standaloneOcrPageRoot(repositories.runs, run) !== undefined) return false;
  const filing = filingRetry(repositories, run, resolve);
  if (filing !== undefined) return filing;
  if (run.lifecycle.outcome !== "failed") return false;
  const parent = repositories.runs.get(run.envelope.parent.runId);
  const descriptor = resolve(run.envelope.workflow);
  const owner = parent === undefined ? undefined : resolve(parent.envelope.workflow);
  if (parent === undefined || owner === undefined || descriptor === undefined
    || !matchesParent(parent, owner) || !matchesContract(run, descriptor)
    || repositories.runtimeConfig.get()?.configFingerprint !== run.envelope.configFingerprint) return false;
  return delegatedRetry({ repositories, reader, run, parent, descriptor, owner });
}

function filingRetry(repositories: AuthorityRepositories, run: RunRecord, resolve: Parameters<typeof aggregateMemberRetryAvailable>[3]) {
  const ancestors = finishedEmergencyContactFilingAncestors(repositories, run);
  if (ancestors !== undefined && (ancestors.member.lifecycle.state === "terminal" || ancestors.root.lifecycle.state === "terminal")) {
    const target = resolve(run.envelope.workflow);
    if (target?.version !== run.envelope.descriptorVersion || target.contractFingerprint !== run.envelope.contractFingerprint) return false;
    try { return authorizeFinishedEmergencyContactFilingRetry(repositories, run) !== undefined; }
    catch (error) {
      if (!(error instanceof RunContinuationRefusedError)) throw error;
    }
    return false;
  }
  return undefined;
}

function matchesContract(run: RunRecord, descriptor: AnyWorkflowDescriptor) {
  return descriptor.contractFingerprint === run.envelope.contractFingerprint && descriptor.version === run.envelope.descriptorVersion;
}

function matchesParent(parent: RunRecord, owner: AnyWorkflowDescriptor) {
  return !(parent.cancelRequested === true
    || parent.lifecycle.state === "parked-write" || parent.lifecycle.state === "parked-gate"
    || parent.lifecycle.state === "terminal" && !["done", "failed"].includes(parent.lifecycle.outcome)
    || !matchesContract(parent, owner));
}

function delegatedRetry({ repositories, reader, run, parent, descriptor, owner }: {
  repositories: AuthorityRepositories; reader: Pick<RunRecordService, "read">; run: RunRecord;
  parent: RunRecord; descriptor: AnyWorkflowDescriptor; owner: AnyWorkflowDescriptor;
}) {
  const authorization = authorizeWorkflowDelegationRefresh(owner, parent);
  const plan = authorization === undefined ? undefined : workflowDelegationAccounting(authorization, parent);
  const roster = parent.envelope.workflow === "process-eid";
  if (roster) {
    if (authorization === undefined || !rosterRetrySource(run, "retry")
      || descriptor.enqueue === "reject-active" && activeRunsForItem(repositories, descriptor.id, run.envelope.itemId).length > 0) return false;
  } else if (plan !== undefined) authenticateOcrOperator(repositories, reader, parent);
  else if (parent.lifecycle.state === "terminal") return false;
  const nodeId = failedMemberNode(repositories, parent, run, plan?.joinNodeId);
  if (nodeId === undefined || delegationRetryWriteRefusal(repositories, run, descriptor) !== undefined) return false;
  return parent.lifecycle.state !== "terminal" || delegationRefreshEligible(repositories, parent, authorization, nodeId);
}

function failedMemberNode(repositories: AuthorityRepositories, parent: RunRecord, run: RunRecord, joinNodeId?: string) {
  const members = repositories.dependencies.groups(parent.envelope.runId)
    .filter(({ manifest, group }) => {
      if (joinNodeId !== undefined) return group.invocation.nodeId === joinNodeId;
      return manifest.join !== "none" && (parent.lifecycle.state === "terminal" || manifest.policy.onChildFailed === "block-parent");
    })
    .flatMap(({ group }) => group.children.filter(member => member.child.envelope.runId === run.envelope.runId)
      .map(member => ({ nodeId: group.invocation.nodeId, dependency: member.dependency })));
  if (members.length !== 1 || members[0]?.dependency.state !== "failed" || childTerminalSettlement(run, repositories)?.state !== "failed") return;
  return members[0].nodeId;
}

export function batchMemberRetryAvailable(repositories: AuthorityRepositories, run: RunRecord,
  descriptor: AnyWorkflowDescriptor | undefined, capabilities?: Readonly<{ retryBatchMembers?: boolean }>): boolean {
  if (capabilities?.retryBatchMembers !== true || run.envelope.parent !== undefined || run.sessionId === undefined
    || run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "failed" || descriptor === undefined
    || !matchesRunDescriptor(run, descriptor) || repositories.runs.admission().state !== "open") return false;
  if (!currentConfiguration(repositories, run)) return false;
  if (descriptor.enqueue === "reject-active" && repositories.runs.listByItem({ workflow: run.envelope.workflow, itemId: run.envelope.itemId })
    .some(attempt => attempt.lifecycle.state !== "terminal")) return false;
  const batch = repositories.runSessions.get(run.sessionId);
  if (batch === undefined || batch.workflow !== run.envelope.workflow) throw new Error("run-retry-batch-unavailable");
  return batch.groupInQueue;
}

export function standaloneReadingRecovery(repositories: AuthorityRepositories, reader: Pick<RunRecordService, "read">,
  run: RunRecord, resolve: (workflowId: string) => AnyWorkflowDescriptor | undefined) {
  const { envelope, lifecycle } = run;
  if (envelope.parent !== undefined || lifecycle.state !== "terminal" || !["failed", "cancelled"].includes(lifecycle.outcome)) return;
  const descriptor = resolve(envelope.workflow);
  if (descriptor?.canonicalInput !== StandaloneOcrCanonicalInput || !matchesRunDescriptor(run, descriptor)
    || repositories.runs.admission().state !== "open") return;
  const source = reader.read(envelope.runId);
  if (source.state !== "present" || source.disposition !== "live" || source.run.version !== run.version
    || descriptor.enqueue === "reject-active" && activeRunsForItem(repositories, envelope.workflow, envelope.itemId).length > 0) return;
  const refusal = standaloneOcrRetryRefusal(repositories, source.run, resolve);
  return { retry: refusal === undefined, message: refusal?.reason === "illegal-transition" ? refusal.message : undefined };
}

function matchesRunDescriptor(run: RunRecord, descriptor: AnyWorkflowDescriptor) {
  return descriptor.id === run.envelope.workflow && descriptor.version === run.envelope.descriptorVersion
    && descriptor.contractFingerprint === run.envelope.contractFingerprint;
}

function currentConfiguration(repositories: AuthorityRepositories, run: RunRecord) {
  const sourceSnapshot = repositories.configSnapshots.get(run.envelope.configSnapshotId);
  if (sourceSnapshot === undefined || sourceSnapshot.fingerprint !== run.envelope.configFingerprint) throw new Error("run-retry-source-snapshot-mismatch");
  const runtime = repositories.runtimeConfig.get();
  if (runtime === undefined) throw new Error("run-retry-runtime-unavailable");
  const settings = repositories.settingsCurrent.get();
  if (settings !== undefined && (settings.revision !== runtime.settingsRevision || settings.settingsFingerprint !== runtime.settingsFingerprint)) return false;
  const snapshot = repositories.configSnapshots.get(runtime.configSnapshotId);
  if (snapshot === undefined || snapshot.fingerprint !== runtime.configFingerprint) throw new Error("run-retry-runtime-snapshot-mismatch");
  return true;
}

export function resumeAwaitsRetriedMembers(repositories: AuthorityRepositories, runId: string): boolean {
  return captureDelegationResume(repositories, runId) === undefined;
}

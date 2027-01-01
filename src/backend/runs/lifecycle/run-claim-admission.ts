import { hasHeldWriteRecheckEvidence, launchHeld, queuedWriteRecheck } from "./held-write-recheck.js";
import type { RunRecordServiceDependencies } from "./run-record-service.js";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { delegationGroupForChild } from "../../storage/sqlite/delegation-authority.js";
import { finishedEmergencyContactFilingClaim } from "../../storage/sqlite/emergency-contact-filing-retry.js";
import { authenticateRootRun } from "../../storage/sqlite/delegation-root-authority.js";
import { hasWriteAnswerAfterStop, recordedFailure } from "../../storage/sqlite/write-answer-authority.js";
import type { RuntimeConfigClaimToken } from "../../../models/config/runtime-generation.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
export function runRuntimeMatches(repositories:Pick<AuthorityRepositories,"runtimeConfig"|"settingsCurrent">,token:RuntimeConfigClaimToken):boolean {
 return repositories.runtimeConfig.matchesClaim(token);
}

function assertDispatchDefinition(parent: RunRecord, child: RunRecord,
  { group: { invocation }, manifest }: ReturnType<typeof delegationGroupForChild>,
  resolveDescriptor: (workflow: string) => AnyWorkflowDescriptor | undefined) {
  const producer = resolveDescriptor(parent.envelope.workflow), target = resolveDescriptor(child.envelope.workflow);
  const node = producer === undefined ? undefined : descriptorRuntimeNodes(producer).find(node => node.id === invocation.nodeId);
  if (producer === undefined || target === undefined || producer.version !== parent.envelope.descriptorVersion
    || producer.contractFingerprint !== parent.envelope.contractFingerprint || target.version !== child.envelope.descriptorVersion
    || target.contractFingerprint !== child.envelope.contractFingerprint || node?.kind !== "child-run") {
    throw new Error("delegation-dispatch-definition-mismatch");
  }
  assertDispatchEdge(node, target, { manifest, invocation });
}

function assertDispatchEdge(node: Extract<ReturnType<typeof descriptorRuntimeNodes>[number], { kind: "child-run" }>, target: AnyWorkflowDescriptor,
  { manifest, invocation }: { manifest: ReturnType<typeof delegationGroupForChild>["manifest"]; invocation: ReturnType<typeof delegationGroupForChild>["group"]["invocation"] }) {
  if (node.target.id !== target.id || node.edgeId !== manifest.edgeId || node.cardinality !== manifest.cardinality
    || node.join !== manifest.join || canonicalJsonStringify(node.policy) !== canonicalJsonStringify(manifest.policy)
    || deriveSchemaHash(node.target.input, "input") !== invocation.target.inputSchemaHash
    || deriveSchemaHash(node.target.result, "output") !== invocation.target.resultSchemaHash) throw new Error("delegation-dispatch-definition-mismatch");
}

export function claimCandidateEligible(repositories: AuthorityRepositories, run: RunRecord, home: string, dependencies: RunRecordServiceDependencies): boolean {
  if (!delegatedCandidateEligible(repositories, run, home, dependencies.resolveDescriptor)) return false;
  if (run.cancelRequested === true || recordedFailure(repositories, run) !== undefined) return true;
  if (launchHeld(run, dependencies)) return hasHeldWriteRecheckEvidence(repositories, run, dependencies.resolveDescriptor?.(run.envelope.workflow));
  if (!queuedWriteRecheck(repositories, run)) return true;
  const interrupted = run.lifecycle.state === "queued" && run.lifecycle.requeuedFrom === "recovery"
    || repositories.writeIntents.listByRun(run.envelope.runId).some(intent =>
      intent.status === "parked" && intent.recheck !== undefined && intent.recheck.expectedRunVersion + 1 !== run.version);
  return !interrupted || hasHeldWriteRecheckEvidence(repositories, run, dependencies.resolveDescriptor?.(run.envelope.workflow));
}

export function delegatedCandidateEligible(repositories: AuthorityRepositories, candidate: RunRecord, homeWorkflow: string,
  resolveDescriptor: ((workflow: string) => AnyWorkflowDescriptor | undefined) | undefined): boolean {
  const { current, ancestry } = claimAncestry(repositories, candidate);
  if (current.envelope.workflow !== homeWorkflow) return false;
  if (candidate.envelope.parent === undefined) return true;
  const scoped = finishedEmergencyContactFilingClaim(repositories, candidate);
  if (scoped === "refused") return false;
  if (scoped === "proved") {
    const target = resolveDescriptor?.(candidate.envelope.workflow);
    return recordedFailure(repositories, candidate) !== undefined
      || target?.version === candidate.envelope.descriptorVersion && target.contractFingerprint === candidate.envelope.contractFingerprint;
  }
  authenticateRootRun(repositories, current);
  if (resolveDescriptor === undefined) throw new Error("delegation-dispatch-resolver-unavailable");
  return eligibleLineage(repositories, candidate, ancestry, resolveDescriptor);
}

function claimAncestry(repositories: AuthorityRepositories, candidate: RunRecord) {
  const ancestry: RunRecord[] = [];
  const visited = new Set<string>();
  let current = candidate;
  for (;;) {
    if (visited.size >= 16 || visited.has(current.envelope.runId)) throw new Error("delegation-ancestry-cycle-or-depth");
    visited.add(current.envelope.runId); ancestry.push(current);
    if (current.envelope.parent === undefined) break;
    const parent = repositories.runs.get(current.envelope.parent.runId);
    if (parent === undefined) throw new Error("delegation-parent-unavailable");
    current = parent;
  }
  return { current, ancestry };
}

export function hasStoppedCascadeAncestor(repositories: AuthorityRepositories, candidate: RunRecord): boolean {
  const { ancestry } = claimAncestry(repositories, candidate);
  const stopped = ancestry.findIndex((run, index) => index > 0
    && (run.cancelRequested === true || (run.lifecycle.state === "terminal" && run.lifecycle.outcome === "cancelled")));
  if (stopped === -1 || finishedEmergencyContactFilingClaim(repositories, candidate) === "proved") return false;
  return ancestry.slice(0, stopped).every((child, index) => {
    const parent = ancestry[index + 1];
    if (parent === undefined) throw new Error("delegation-parent-unavailable");
    return repositories.dependencies.lifecycleEdgeForChild(parent.envelope.runId, child.envelope.runId)?.policy.cascadeCancel !== "independent";
  });
}

function eligibleLineage(repositories: AuthorityRepositories, candidate: RunRecord, ancestry: RunRecord[],
  resolveDescriptor: (workflow: string) => AnyWorkflowDescriptor | undefined): boolean {
  const onlyEnds = recordedFailure(repositories, candidate) !== undefined;
  for (const [index, child] of ancestry.slice(0, -1).entries()) {
    const parent = ancestry[index + 1];
    if (parent === undefined) throw new Error("delegation-parent-unavailable");
    const link = delegationGroupForChild(repositories,parent.envelope.runId,child.envelope.runId);
    const { manifest, group } = link;
    if (child === candidate && !group.children.some(member => member.child.envelope.runId === child.envelope.runId)) throw new Error("delegation-dispatch-membership-unavailable");
    if (parent.cancelRequested === true && manifest.policy.cascadeCancel !== "independent" && !hasWriteAnswerAfterStop(repositories, candidate)
      && (child.cancelRequested !== true || runClaim(child) !== undefined)) return false;
    if (!onlyEnds) assertDispatchDefinition(parent, child, link, resolveDescriptor);
  }
  return true;
}

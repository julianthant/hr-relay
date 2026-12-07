import { authenticateDelegationRefresh, authenticateDelegationRevisionRefresh } from "./delegation-refresh.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { authenticateRootRun, authenticateRunPriority, type RootRunProof } from "./delegation-root-authority.js";
import { z } from "zod";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import { ChildTerminalDependencySchema, readRunPreviewResult, DelegationTerminalDependencySchema, DelegationTerminalEvidenceSchema, delegationDependencyRecord } from "../../../models/run/result.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { delegationChildInputFingerprint, delegationPlanFingerprint } from "../../../models/workflow/delegation.js";
import { delegatedStepOmissions, type StepOmissionEntry } from "../../../models/workflow/step-omission.js";
import { retainedRunProtectedBindings, valueFreeProtectedData } from "../../../models/write-safety/protected-input.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { delegationInvocationCommandId } from "../../../rules/commands/lifecycle-command-id.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { delegationReadiness, type DelegationManifest, type DelegationReadiness, type DependencyRecord } from "../../../rules/workflow/dependencies.js";
import { DelegationAdmissionRequestSchema, DelegationInvocationRequestSchema, DelegationScopeEvidenceSchema, DelegationSettlementRequestSchema } from "./delegation-contracts.js";
import type { AuthorityRepositories } from "./authority-repositories.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import type { QueueParent } from "../../../models/dashboard/queue-parent.js";
import { CancellationSourceSchema, CanonicalCreateRunRequestSchema, CanonicalRequeueRequestSchema, CanonicalWorkerTransitionRequestSchema } from "./run-store-contracts.js";
import { finishedEmergencyContactFilingClaim } from "./emergency-contact-filing-retry.js";
import { authenticateOperatorSource, childTerminalSettlement, readChildTerminalSettlement, manualRetryEvidence, readAppliedDelegationResume, resolveDelegationRetry } from "./delegation-retry-lineage.js";

type OriginalDelegationMember = { entry: DelegationManifest["children"][number]; original: RunRecord; dependency: DependencyRecord };
type OriginalDelegationProof = { parent: RunRecord; invocation: z.infer<typeof DelegationInvocationRequestSchema>; children: OriginalDelegationMember[] };
type DelegationGroupProof = { parent: RunRecord; invocation: OriginalDelegationProof["invocation"];
  children: (OriginalDelegationMember & ReturnType<typeof resolveDelegationRetry> & {
    terminal: (Exclude<ReturnType<typeof readChildTerminalSettlement>, undefined> & { run: RunRecord }) | undefined;
  })[] };
type MemoizedProofs<Proof> = Map<string, { manifest: string; proof: Proof }>;
/** Successful authentications against one repositories object, each bound to the exact manifest or run it was authenticated for; a refused home is not kept. */
export type DelegationAuthenticationMemo = { originals: MemoizedProofs<OriginalDelegationProof>; groups: MemoizedProofs<DelegationGroupProof>;
  roots: Map<string, { run: string; proof: RootRunProof }>; homes: Map<string, string>;
  parents: Map<string, ReadonlyMap<string, QueueParent>> };

export const newDelegationAuthenticationMemo = (): DelegationAuthenticationMemo => ({ originals: new Map(), groups: new Map(), roots: new Map(), homes: new Map(), parents: new Map() });

/** Authenticates against the open read snapshot's memo and copies the result out of it; outside a read snapshot the memo lasts for this one call. */
function authenticated<Result>(repositories: AuthorityRepositories, authenticate: (memo: DelegationAuthenticationMemo) => Result): Result {
  const shared = repositories.dependencies.snapshotMemo(repositories);
  return shared === undefined ? authenticate(newDelegationAuthenticationMemo()) : structuredClone(authenticate(shared));
}
function memoizedProof<Proof>(proofs: MemoizedProofs<Proof>, manifest: DelegationManifest): Proof | undefined {
  const cached = proofs.get(manifest.manifestId);
  return cached !== undefined && cached.manifest === canonicalJsonStringify(manifest) ? cached.proof : undefined;
}

export const memoizedDelegationGroup = (memo: DelegationAuthenticationMemo, manifest: DelegationManifest) => memoizedProof(memo.groups, manifest);

export function authenticateOriginalDelegationGroup(repositories: AuthorityRepositories, manifest: DelegationManifest, scopePath = new Set<string>()): OriginalDelegationProof {
  return authenticated(repositories,memo => authenticateOriginalGroup(repositories,manifest,scopePath,memo));
}

/** A caller that passes its own memo copies the proof itself. */
export function authenticateDelegationGroup(repositories: AuthorityRepositories, manifest: DelegationManifest, scopePath = new Set<string>(),
  memo?: DelegationAuthenticationMemo): DelegationGroupProof {
  return memo === undefined ? authenticated(repositories,shared => authenticateGroup(repositories,manifest,scopePath,shared))
    : authenticateGroup(repositories,manifest,scopePath,memo);
}

function authenticateOriginalGroup(repositories: AuthorityRepositories, manifest: DelegationManifest, scopePath: Set<string>, memo: DelegationAuthenticationMemo): OriginalDelegationProof {
  if (scopePath.has(manifest.manifestId)) throw new Error("delegation-scope-cycle");
  const cached = memoizedProof(memo.originals, manifest);
  if (cached !== undefined) return cached;
  const nextScopePath = new Set(scopePath).add(manifest.manifestId);
  const parent = repositories.runs.get(manifest.parentRunId);
  const command = repositories.lifecycleJournal.findDelegationInvocation(manifest.manifestId);
  const audit = command === undefined ? undefined : repositories.lifecycleJournal.findAuditByCommand(command.commandId);
  if (parent === undefined || command === undefined || command.operation !== "delegation-invocation" || audit === undefined
    || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.result.kind !== "run" || audit.result.runId !== parent.envelope.runId
    || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)) throw new Error("delegation-invocation-authority-unavailable");
  const invocation = DelegationInvocationRequestSchema.parse(command.request);
  const expectedCommandId = delegationInvocationCommandId(invocation);
  if ((invocation.revision === undefined) !== (manifest.revision === undefined)) throw new Error("delegation-revision-binding-mismatch");
  let previousManifest: DelegationManifest | undefined;
  if (invocation.revision !== undefined && manifest.revision !== undefined) {
    previousManifest = repositories.delegationManifests.get(manifest.revision.previousManifestId);
    if (previousManifest === undefined) throw new Error("delegation-revision-predecessor-unavailable");
    const previous = authenticateOriginalGroup(repositories,previousManifest,nextScopePath,memo);
    if (previous.parent.envelope.runId !== parent.envelope.runId || previous.invocation.nodeId !== invocation.nodeId
      || previous.invocation.commandId !== invocation.revision.previousInvocationCommandId
      || manifest.revision.previousInvocationCommandId !== invocation.revision.previousInvocationCommandId || previous.invocation.edgeId !== invocation.edgeId
      || previous.invocation.cardinality !== invocation.cardinality || previous.invocation.join !== invocation.join
      || canonicalJsonStringify(previous.invocation.policy) !== canonicalJsonStringify(invocation.policy)
      || invocation.revision.refreshCommandId !== manifest.revision.refreshCommandId
      || invocation.revision.settlementCommandId !== manifest.revision.settlementCommandId) throw new Error("delegation-revision-binding-mismatch");
    authenticateDelegationRevisionRefresh(repositories,parent,invocation.revision,audit.result.appliedVersion);
  }
  if (invocation.commandId !== expectedCommandId
    || invocation.runId !== parent.envelope.runId || invocation.attempt !== parent.envelope.attempt
    || invocation.planFingerprint !== delegationPlanFingerprint({ ...invocation, workflowId: invocation.target.workflowId })
    || invocation.definitionFingerprint !== parent.envelope.contractFingerprint || invocation.edgeId !== manifest.edgeId
    || invocation.manifestId !== manifest.manifestId || invocation.planFingerprint !== manifest.manifestFingerprint
    || invocation.parentInputDigest !== sha256Hex(canonicalJsonStringify(valueFreeProtectedData(parent.input)))
    || invocation.dryRun !== parent.envelope.dryRun || invocation.configSnapshotId !== parent.envelope.configSnapshotId
    || invocation.configFingerprint !== parent.envelope.configFingerprint) throw new Error("delegation-invocation-binding-mismatch");
  if (manifest.inputSchemaHash !== invocation.target.inputSchemaHash || manifest.resultSchemaHash !== invocation.target.resultSchemaHash
    || manifest.cardinality !== invocation.cardinality || manifest.join !== invocation.join
    || canonicalJsonStringify(manifest.policy) !== canonicalJsonStringify(invocation.policy)
    || manifest.children.length !== invocation.children.length) throw new Error("delegation-manifest-binding-mismatch");
  const approvals = readScopeEvidence(repositories, parent, invocation.scopeEvidence, nextScopePath, memo);
  if (sha256Hex(canonicalJsonStringify(valueFreeProtectedData(approvals))) !== invocation.approvalDigest) throw new Error("delegation-approval-binding-mismatch");
  const previousMembers = new Map<string, number>();
  let reuseSource: DelegationGroupProof | undefined;
  const children = manifest.children.map((entry, index) => {
    const planned = invocation.children[index], child = repositories.runs.get(entry.childRunId), dependency = repositories.dependencies.get(entry.dependencyId);
    if (canonicalJsonStringify(entry.reuse ?? null) !== canonicalJsonStringify(planned?.reuse ?? null)) throw new Error("delegation-reuse-binding-mismatch");
    if (entry.reuse !== undefined) {
      if (manifest.revision === undefined || entry.reuse.manifestId !== manifest.revision.previousManifestId
        || planned?.sourceRecordIds === undefined || child === undefined || dependency === undefined) throw new Error("delegation-reuse-source-unavailable");
      if (previousManifest === undefined) throw new Error("delegation-reuse-source-unavailable");
      if (reuseSource === undefined) {
        reuseSource = authenticateGroup(repositories, previousManifest, nextScopePath, memo);
        for (const [index, member] of reuseSource.children.entries()) {
          const id = member.dependency.dependencyId;
          if (!previousMembers.has(id)) previousMembers.set(id, index);
        }
      }
      const previous = reuseSource;
      const sourceIndex = previousMembers.get(entry.reuse.dependencyId) ?? -1;
      const source = previous.children[sourceIndex], sourcePlan = previous.invocation.children[sourceIndex];
      const terminal = repositories.runResults.getSettlement(entry.reuse.runId,entry.reuse.appliedVersion);
      if (source === undefined || sourcePlan === undefined || !source.history.includes(child.envelope.runId) || terminal?.run.completion?.kind !== "done"
        || terminal.run.envelope.runId !== child.envelope.runId || terminal.result.resultSchemaHash !== invocation.target.resultSchemaHash
        || readRunPreviewResult(terminal.result) !== undefined || entry.reuse.runId !== entry.childRunId
        || canonicalJsonStringify(sourcePlan.sourceRecordIds ?? null) !== canonicalJsonStringify(planned.sourceRecordIds)
        || sourcePlan.canonicalInputFingerprint !== planned.canonicalInputFingerprint || entry.canonicalInputFingerprint !== planned.canonicalInputFingerprint
        || delegationChildInputFingerprint(child.input.parsed.value) !== planned.canonicalInputFingerprint
        || canonicalJsonStringify(previous.invocation.target) !== canonicalJsonStringify(invocation.target)
        || previous.invocation.configSnapshotId !== invocation.configSnapshotId || previous.invocation.configFingerprint !== invocation.configFingerprint
        || dependency.manifestId !== manifest.manifestId || dependency.parentRunId !== parent.envelope.runId || dependency.edgeId !== manifest.edgeId
        || dependency.childRunId !== child.envelope.runId || dependency.childItemId !== child.envelope.itemId || entry.childItemId !== child.envelope.itemId
        || canonicalJsonStringify(dependency.policy) !== canonicalJsonStringify(manifest.policy)) throw new Error("delegation-reuse-binding-mismatch");
      return { entry, original: child, dependency };
    }
    const createId = lifecycleCommandId("delegation-child-create", { invocationCommandId: command.commandId, index });
    const create = repositories.lifecycleJournal.getCommand(createId), created = repositories.lifecycleJournal.findAuditByCommand(createId);
    if (planned === undefined || child === undefined || create === undefined || !("kind" in create) || create.kind !== "run-lifecycle"
      || create.operation !== "create" || created === undefined || !("kind" in created) || created.kind !== "run-lifecycle"
      || created.result.kind !== "run" || created.result.runId !== child.envelope.runId || canonicalJsonStringify(created.request) !== canonicalJsonStringify(create)
      || entry.childItemId !== planned.childItemId || entry.canonicalInputFingerprint !== planned.canonicalInputFingerprint
      || child.envelope.parent?.runId !== parent.envelope.runId || child.envelope.parent.edgeId !== manifest.edgeId
      || child.envelope.parent.tracePrefix !== parent.envelope.traceId || child.envelope.workflow !== invocation.target.workflowId
      || child.envelope.itemId !== planned.childItemId || child.envelope.descriptorVersion !== invocation.target.descriptorVersion
      || child.envelope.contractFingerprint !== invocation.target.contractFingerprint || child.envelope.dryRun !== invocation.dryRun
      || child.envelope.configSnapshotId !== invocation.configSnapshotId || child.envelope.configFingerprint !== invocation.configFingerprint
      || child.input.ingressSchemaHash !== invocation.target.inputSchemaHash || child.input.parsed.schemaHash !== invocation.target.canonicalInputSchemaHash
      || delegationChildInputFingerprint(child.input.parsed.value) !== planned.canonicalInputFingerprint) throw new Error("delegation-child-binding-mismatch");
    const requested = CanonicalCreateRunRequestSchema.parse(create.request);
    if (manifest.revision !== undefined && requested.recovery !== "restart-from-start") throw new Error("delegation-revision-fresh-read-required");
    authenticateRunPriority(repositories, child, requested.priority, LOCAL_OPERATOR_ACTOR_ID);
    const creationFields = ["workflow", "descriptorVersion", "contractFingerprint",
      "configSnapshotId", "configFingerprint", "requestedInstance", "resolvedInstance", "shape", "dryRun", "browserMode",
      "captureBrowserScreenshots", "recovery", "stepOmissions", "sourceBound", "parent", "retryOf"] as const;
    if (creationFields.some(field => canonicalJsonStringify(requested[field] ?? null) !== canonicalJsonStringify(child.envelope[field] ?? null))
      || canonicalJsonStringify(child.envelope.stepOmissions ?? null) !== canonicalJsonStringify(delegatedStepOmissions(parent.envelope.stepOmissions, invocation.target.workflowId) ?? null)
      || requested.appVersion !== child.appVersion || requested.sessionId !== child.sessionId) throw new Error("delegation-child-options-authority-mismatch");
    if (canonicalJsonStringify(valueFreeProtectedData(child.input, retainedRunProtectedBindings(child))) !== canonicalJsonStringify(requested.input)
      || canonicalJsonStringify(child.envelope.resolvedInstance) !== canonicalJsonStringify(requested.resolvedInstance)
      || canonicalJsonStringify(child.envelope.requestedInstance ?? {}) !== canonicalJsonStringify(requested.requestedInstance ?? {})) throw new Error("delegation-child-input-authority-mismatch");
    if (dependency === undefined || dependency.manifestId !== manifest.manifestId || dependency.edgeId !== manifest.edgeId
      || dependency.parentRunId !== parent.envelope.runId || dependency.childRunId !== child.envelope.runId || dependency.childItemId !== child.envelope.itemId
      || canonicalJsonStringify(dependency.policy) !== canonicalJsonStringify(manifest.policy)) throw new Error("delegation-dependency-binding-mismatch");
    return { entry, original: child, dependency };
  });
  const proof = { parent, invocation, children };
  memo.originals.set(manifest.manifestId,{ manifest: canonicalJsonStringify(manifest), proof });
  return proof;
}

function authenticateGroup(repositories: AuthorityRepositories, manifest: DelegationManifest, scopePath: Set<string>, memo: DelegationAuthenticationMemo): DelegationGroupProof {
  if (scopePath.has(manifest.manifestId)) throw new Error("delegation-scope-cycle");
  const cached = memoizedProof(memo.groups, manifest);
  if (cached !== undefined) return cached;
  const { parent, invocation, children: original } = authenticateOriginalGroup(repositories, manifest, scopePath,memo);
  const children = original.map(({ entry, original: child, dependency }) => {
    const effective = resolveDelegationRetry(repositories, manifest, invocation, child, dependency.dependencyId);
    const retained = dependency.state === "active" ? undefined : dependency.settlement === undefined
      ? repositories.runResults.getInitialSettlement(effective.child.envelope.runId)
      : repositories.runResults.getSettlement(effective.child.envelope.runId, dependency.settlement.appliedVersion);
    const settledRun = retained?.run ?? effective.child;
    if (dependency.settlement !== undefined && (retained === undefined || settledRun.delegationRefresh?.commandId !== dependency.settlement.commandId)) throw new Error("delegation-dependency-settlement-unavailable");
    authenticateDelegationRefresh(repositories, settledRun);
    const terminal = readChildTerminalSettlement(settledRun, () => retained?.result ?? repositories.runResults.get(effective.child.envelope.runId));
    if (terminal?.state === "satisfied" && terminal.result.resultSchemaHash !== invocation.target.resultSchemaHash
      && terminal.kind !== "preview") throw new Error("delegation-child-result-schema-mismatch");
    if (dependency.state !== "active" && terminal?.state !== dependency.state) throw new Error("delegation-dependency-evidence-mismatch");
    if (dependency.version !== 1 + 2 * (effective.history.length - 1) + (dependency.state === "active" ? 0 : 1)) throw new Error("delegation-dependency-version-authority-mismatch");
    if (dependency.state !== "active" && terminal !== undefined) {
      const settlementId = lifecycleCommandId("delegation-settlement", { dependencyId: dependency.dependencyId,
        childRunId: effective.child.envelope.runId, childAttempt: effective.child.envelope.attempt, resultDigest: terminal.result.resultDigest, ...(dependency.settlement === undefined ? {} : { settlement: dependency.settlement }) });
      const settled = repositories.lifecycleJournal.getCommand(settlementId), audit = repositories.lifecycleJournal.findAuditByCommand(settlementId);
      if (settled === undefined || !("kind" in settled) || settled.kind !== "run-lifecycle" || settled.operation !== "delegation-settlement"
        || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.result.kind !== "run"
        || audit.result.runId !== effective.child.envelope.runId || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(settled)) throw new Error("delegation-settlement-authority-unavailable");
      const proof = DelegationSettlementRequestSchema.parse(settled.request);
      if (proof.expectedVersion !== dependency.version - 1 || proof.dependencyId !== dependency.dependencyId || proof.runId !== effective.child.envelope.runId
        || proof.childAttempt !== effective.child.envelope.attempt || proof.resultDigest !== terminal.result.resultDigest
        || proof.state !== dependency.state || proof.now !== dependency.updatedAt
        || canonicalJsonStringify(proof.settlement ?? null) !== canonicalJsonStringify(dependency.settlement ?? null)) throw new Error("delegation-settlement-binding-mismatch");
    }
    return { entry, original: child, ...effective, dependency, terminal: terminal === undefined ? undefined : { ...terminal, run: settledRun } };
  });
  const proof = { parent, invocation, children };
  memo.groups.set(manifest.manifestId,{ manifest: canonicalJsonStringify(manifest), proof });
  return proof;
}
function groupForProjection(repositories: AuthorityRepositories, manifest: DelegationManifest) {
  const memo = repositories.dependencies.snapshotMemo(repositories);
  return (memo === undefined ? undefined : memoizedDelegationGroup(memo, manifest)) ?? repositories.dependencies.authenticateGroup(manifest);
}

export function readDelegationEvidence(repositories: AuthorityRepositories, parentRunId: string, nodeId: string, scopePath = new Set<string>()) {
  const parent = repositories.runs.get(parentRunId);
  if (parent === undefined) throw new Error("delegation-parent-unavailable");
  const selected = currentDelegationManifests(repositories,parentRunId).filter(manifest =>
    repositories.lifecycleJournal.findDelegationInvocation(manifest.manifestId)?.request !== undefined
      && DelegationInvocationRequestSchema.parse(repositories.lifecycleJournal.findDelegationInvocation(manifest.manifestId)?.request).nodeId === nodeId);
  if (selected.length !== 1 || selected[0] === undefined) throw new Error("delegation-invocation-authority-unavailable");
  const commandId = repositories.lifecycleJournal.findDelegationInvocation(selected[0].manifestId)?.commandId;
  if (commandId === undefined) throw new Error("delegation-invocation-authority-unavailable");
  const evidence = readDelegationInvocationEvidence(repositories, commandId, scopePath);
  if (evidence.parentRunId !== parentRunId || evidence.nodeId !== nodeId) throw new Error("delegation-invocation-binding-mismatch");
  return evidence;
}

export function readDelegationInvocationEvidence(repositories: AuthorityRepositories, commandId: string, scopePath = new Set<string>(),
  cited?: z.infer<typeof DelegationTerminalDependencySchema> | z.infer<typeof ChildTerminalDependencySchema>): z.infer<typeof DelegationTerminalEvidenceSchema> {
  return authenticated(repositories, memo => readInvocationEvidence(repositories, commandId, scopePath, cited, memo));
}

function readInvocationEvidence(repositories: AuthorityRepositories, commandId: string, scopePath: Set<string>,
  cited: z.infer<typeof DelegationTerminalDependencySchema> | z.infer<typeof ChildTerminalDependencySchema> | undefined, memo: DelegationAuthenticationMemo) {
  const childCitation = cited?.state === "child-resolved" ? ChildTerminalDependencySchema.parse(cited) : undefined;
  let citation = cited === undefined || childCitation !== undefined ? undefined : DelegationTerminalDependencySchema.parse(cited);
  const command = repositories.lifecycleJournal.getCommand(commandId);
  if (command === undefined || !("kind" in command) || command.kind !== "run-lifecycle" || command.operation !== "delegation-invocation") throw new Error("delegation-invocation-authority-unavailable");
  const invocation = DelegationInvocationRequestSchema.parse(command.request);
  if (command.commandId !== commandId || invocation.commandId !== commandId) throw new Error("delegation-invocation-binding-mismatch");
  const parentRunId = invocation.runId, nodeId = invocation.nodeId;
  const manifest = repositories.delegationManifests.get(invocation.manifestId);
  if (manifest === undefined) throw new Error("delegation-group-incomplete");
  if (childCitation !== undefined) {
    const child = manifest.children[0];
    if (manifest.revision !== undefined || manifest.cardinality !== "one" || manifest.join !== "one" || manifest.children.length !== 1 || child === undefined) throw new Error("delegation-cited-receipt-mismatch");
    citation = DelegationTerminalDependencySchema.parse({ state: "delegation-resolved", nodeId, parentRunId, edgeId: manifest.edgeId,
      invocationCommandId: commandId, manifest, members: [{ ...childCitation.child, dependencyId: child.dependencyId, lifecycle: "done" }],
      ...(childCitation.operationSources === undefined ? {} : { operationSources: childCitation.operationSources }),
      ...(childCitation.operationLineage === undefined ? {} : { operationLineage: childCitation.operationLineage }),
    });
  }
  if (manifest.join === "none") {
    authenticateOriginalGroup(repositories, manifest, scopePath, memo);
    const evidence = DelegationTerminalEvidenceSchema.parse({ state: "delegation-resolved", nodeId, parentRunId,
      edgeId: manifest.edgeId, invocationCommandId: invocation.commandId, manifest, children: [] });
    if (citation !== undefined && canonicalJsonStringify(delegationDependencyRecord(evidence)) !== canonicalJsonStringify(citation)) throw new Error("delegation-cited-receipt-mismatch");
    return evidence;
  }
  const children = authenticateGroup(repositories, manifest, scopePath, memo).children.map((member, index) => {
    const reference = citation?.members[index];
    if (citation !== undefined && (reference === undefined || !member.history.includes(reference.runId))) throw new Error("delegation-cited-member-unavailable");
    const retained = reference === undefined ? undefined : reference.settlement === undefined
      ? repositories.runResults.getInitialSettlement(reference.runId)
      : repositories.runResults.getSettlement(reference.runId,reference.settlement.appliedVersion);
    if (reference !== undefined && (retained === undefined || reference.settlement !== undefined
      && retained.run.delegationRefresh?.commandId !== reference.settlement.commandId)) throw new Error("delegation-cited-settlement-unavailable");
    const child = retained?.run ?? member.terminal?.run ?? member.child;
    const terminal = retained === undefined ? member.terminal ?? childTerminalSettlement(child,repositories)
      : readChildTerminalSettlement(child,() => retained.result);
    if (terminal === undefined) throw new Error("delegation-outcome-not-terminal");
    const source = terminal.state === "cancelled" ? delegationCancellationAvailability(repositories, child.envelope.runId) : undefined;
    if (source?.state === "unavailable") throw new Error(`delegation-child-cancellation-${source.reason}-unavailable`);
    return { run: child, result: terminal.result, ...(source === undefined ? {} : { cancellation: source.outcome }) };
  });
  const evidence = DelegationTerminalEvidenceSchema.parse({ state: "delegation-resolved", nodeId, parentRunId,
    edgeId: manifest.edgeId, invocationCommandId: invocation.commandId, manifest, children });
  if (citation !== undefined && canonicalJsonStringify(delegationDependencyRecord(evidence)) !== canonicalJsonStringify(citation)) throw new Error("delegation-cited-receipt-mismatch");
  return evidence;
}

export function authenticateDescendantHome(repositories: AuthorityRepositories, candidate: RunRecord, homeWorkflow: string): boolean {
  const homes = repositories.dependencies.snapshotMemo(repositories)?.homes;
  if (homes === undefined) return authenticateHome(repositories, candidate, homeWorkflow);
  const key = canonicalJsonStringify([candidate.envelope.runId, homeWorkflow]), run = canonicalJsonStringify(candidate);
  if (homes.get(key) === run) return true;
  const home = authenticateHome(repositories, candidate, homeWorkflow);
  if (home) homes.set(key, run);
  return home;
}
function authenticateHome(repositories: AuthorityRepositories, candidate: RunRecord, homeWorkflow: string): boolean {
  const ancestry: RunRecord[] = [], visited = new Set<string>();
  let child = candidate;
  while (true) {
    if (visited.size >= 16 || visited.has(child.envelope.runId)) throw new Error("delegation-ancestry-cycle-or-depth");
    visited.add(child.envelope.runId); ancestry.push(child);
    if (child.envelope.parent === undefined) break;
    const parent = repositories.runs.get(child.envelope.parent.runId);
    if (parent === undefined) throw new Error("delegation-parent-unavailable");
    child = parent;
  }
  if (child.envelope.workflow !== homeWorkflow) return false;
  if (candidate.envelope.parent === undefined) return true;
  const scoped = finishedEmergencyContactFilingClaim(repositories, candidate); if (scoped !== undefined) return scoped === "proved";
  authenticateRootRun(repositories, child);
  for (const [index, member] of ancestry.slice(0, -1).entries()) {
    const parent = ancestry[index + 1];
    if (parent === undefined) throw new Error("delegation-parent-unavailable");
    const selected = findDelegationGroupForChild(repositories, parent.envelope.runId, member.envelope.runId,
      manifest => groupForProjection(repositories, manifest));
    if (index === 0 && !selected.group.children.some(entry => entry.child.envelope.runId === member.envelope.runId)) throw new Error("delegation-dispatch-membership-unavailable");
    // A cancelled child may settle cancellation or its own fenced write.
    if (parent.cancelRequested === true && selected.manifest.policy.cascadeCancel !== "independent"
      && (member.cancelRequested !== true || runClaim(member) !== undefined
        && !repositories.writeIntents.listByRun(member.envelope.runId).some(intent => (intent.status === "attempting" || intent.status === "committed" || intent.status === "parked")
          && intent.runAttempt === member.envelope.attempt))) return false;
  }
  return true;
}

export function retainedDelegationManifests(repositories: AuthorityRepositories, parentRunId: string): readonly DelegationManifest[] {
  const manifests = repositories.delegationManifests.listByParentRun(parentRunId);
  const invocations = repositories.lifecycleJournal.listDelegationInvocations(parentRunId)
    .map(command => DelegationInvocationRequestSchema.parse(command.request));
  const dependencies = repositories.dependencies.listByParentRun(parentRunId);
  const invoked = new Set(invocations.map(invocation => invocation.manifestId));
  if (manifests.some(manifest => !invoked.has(manifest.manifestId))) throw new Error("delegation-invocation-authority-unavailable");
  const members = new Map(manifests.map(manifest => [manifest.manifestId, new Set(manifest.children.map(child => child.dependencyId))]));
  if (invocations.length !== manifests.length || dependencies.length !== manifests.reduce((count, manifest) => count + manifest.children.length, 0)
    || invocations.some(invocation => !members.has(invocation.manifestId))
    || dependencies.some(dependency => members.get(dependency.manifestId)?.has(dependency.dependencyId) !== true)) throw new Error("delegation-group-incomplete");
  return manifests;
}

export function currentDelegationManifests(repositories: AuthorityRepositories, parentRunId: string, throughVersion = Number.POSITIVE_INFINITY): readonly DelegationManifest[] {
  const groups = new Map<string,DelegationManifest[]>();
  for (const manifest of retainedDelegationManifests(repositories, parentRunId)) {
    const command = repositories.lifecycleJournal.findDelegationInvocation(manifest.manifestId);
    const audit = command === undefined ? undefined : repositories.lifecycleJournal.findAuditByCommand(command.commandId);
    if (command === undefined || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle" || audit.result.kind !== "run") throw new Error("delegation-invocation-authority-unavailable");
    if (audit.result.appliedVersion <= throughVersion) {
      const invocation = DelegationInvocationRequestSchema.parse(command.request);
      const entries = groups.get(invocation.nodeId) ?? [];
      entries.push(manifest); groups.set(invocation.nodeId,entries);
    }
  }
  return [...groups.values()].map(manifests => {
    const referenced = new Set(manifests.flatMap(manifest => manifest.revision === undefined ? [] : [manifest.revision.previousManifestId]));
    const heads = manifests.filter(manifest => !referenced.has(manifest.manifestId));
    if (heads.length !== 1 || heads[0] === undefined) throw new Error("delegation-revision-chain-unavailable");
    const visited = new Set<string>(), byId = new Map(manifests.map(manifest => [String(manifest.manifestId),manifest]));
    let current: DelegationManifest | undefined = heads[0];
    while (current !== undefined) {
      if (visited.has(current.manifestId)) throw new Error("delegation-revision-cycle");
      visited.add(current.manifestId);
      if (current.revision === undefined) break;
      const previousId: string = current.revision.previousManifestId;
      current = byId.get(previousId);
      if (current === undefined) throw new Error("delegation-revision-predecessor-unavailable");
    }
    if (visited.size !== manifests.length) throw new Error("delegation-revision-chain-unavailable");
    return heads[0];
  });
}

export function selectDelegationGroupForChild<Group extends { manifest: DelegationManifest; group: { children: readonly { history: readonly string[] }[] } }>(
  groups: readonly Group[], currentIds: ReadonlySet<string>, childRunId: string): Group | undefined {
  const matches = groups.filter(({ group }) => group.children.some(member => member.history.includes(childRunId)));
  const current = matches.filter(({ manifest }) => currentIds.has(manifest.manifestId));
  const selected = current.length === 0 ? matches.filter(candidate => !matches.some(other => other.manifest.revision?.previousManifestId === candidate.manifest.manifestId)) : current;
  if (selected.length > 1) throw new Error("delegation-child-membership-unavailable");
  return selected[0];
}

export function delegationGroupForChild(repositories: AuthorityRepositories, parentRunId: string, childRunId: string) {
  return findDelegationGroupForChild(repositories, parentRunId, childRunId, manifest => repositories.dependencies.authenticateGroup(manifest));
}

function findDelegationGroupForChild(repositories: AuthorityRepositories, parentRunId: string, childRunId: string,
  authenticateGroup: (manifest: DelegationManifest) => DelegationGroupProof) {
  const currentManifests = currentDelegationManifests(repositories,parentRunId), currentIds = new Set(currentManifests.map(manifest => String(manifest.manifestId)));
  const authenticate = (manifests: readonly DelegationManifest[]) => manifests.map(manifest => ({ manifest, group: authenticateGroup(manifest) }));
  const current = selectDelegationGroupForChild(authenticate(currentManifests),currentIds,childRunId);
  const selected = current ?? selectDelegationGroupForChild(authenticate(retainedDelegationManifests(repositories,parentRunId).filter(manifest => !currentIds.has(manifest.manifestId))),currentIds,childRunId);
  if (selected === undefined) throw new Error("delegation-child-membership-unavailable");
  return selected;
}

export function readDelegationWait(repositories: AuthorityRepositories, parent: RunRecord, descriptor: AnyWorkflowDescriptor) {
  return readReleasedDelegation(repositories, parent, descriptor);
}

function readReleasedDelegation(repositories: AuthorityRepositories, parent: RunRecord, descriptor?: AnyWorkflowDescriptor) {
  if (parent.lifecycle.state !== "queued" || Number(parent.claimGeneration) === 0) return undefined;
  const retained = repositories.lifecycleJournal.listDelegationAdmissions(parent.envelope.runId, parent.claimGeneration);
  const first = retained[0];
  if (first === undefined) return undefined;
  const held = DelegationAdmissionRequestSchema.parse(first.request);
  const admissions = retained.map(command => ({ command, request: DelegationAdmissionRequestSchema.parse(command.request) }))
    .filter(({ request }) => request.expectedVersion === held.expectedVersion);
  const admitted = admissions.map(({ command, request }) => {
    const audit = repositories.lifecycleJournal.findAuditByCommand(command.commandId);
    if (command.operation !== "delegation-admission" || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle"
      || audit.result.kind !== "run" || audit.result.runId !== parent.envelope.runId
      || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)
      || request.runId !== parent.envelope.runId || canonicalJsonStringify(request.claim) !== canonicalJsonStringify(held.claim)
      || Number(request.claim.claimGeneration) !== Number(parent.claimGeneration)
      || command.commandId !== lifecycleCommandId("delegation-admission", { invocationCommandId: request.invocationCommandId,
        claimGeneration: request.claim.claimGeneration, version: request.expectedVersion })) throw new Error("delegation-admission-authority-unavailable");
    if (parent.version < audit.result.appliedVersion || request.expectedVersion > parent.version) throw new Error("delegation-admission-binding-mismatch");
    return { command, request, appliedVersion: audit.result.appliedVersion };
  });
  if (admitted.every(entry => entry.appliedVersion === held.expectedVersion)) return undefined;
  if (admitted.some(entry => entry.appliedVersion !== held.expectedVersion + 1)) throw new Error("delegation-admission-binding-mismatch");
  const transition = repositories.lifecycleJournal.findDelegationOwner(parent.envelope.runId, parent.claimGeneration, held.expectedVersion);
  const transitioned = transition === undefined ? undefined : repositories.lifecycleJournal.findAuditByCommand(transition.commandId);
  if (transition === undefined || transition.operation !== "worker-transition" || transitioned === undefined || !("kind" in transitioned)
    || transitioned.kind !== "run-lifecycle" || transitioned.result.kind !== "run" || transitioned.result.runId !== parent.envelope.runId
    || transitioned.result.appliedVersion > held.expectedVersion
    || canonicalJsonStringify(transitioned.request) !== canonicalJsonStringify(transition)) throw new Error("delegation-owner-authority-unavailable");
  const running = CanonicalWorkerTransitionRequestSchema.parse(transition.request);
  if (running.runId !== parent.envelope.runId || canonicalJsonStringify(running.claim) !== canonicalJsonStringify(held.claim)
    || running.lifecycle.state !== "running" || running.lifecycle.currentNodeId === undefined
    || running.lifecycle.workerId !== held.claim.workerId) throw new Error("delegation-owner-binding-mismatch");
  const nodeId = running.lifecycle.currentNodeId;
  if (descriptor !== undefined && (descriptor.id !== parent.envelope.workflow || descriptor.version !== parent.envelope.descriptorVersion
    || descriptor.contractFingerprint !== parent.envelope.contractFingerprint)) throw new Error("delegation-admission-binding-mismatch");
  const nodes = descriptor === undefined ? undefined : descriptorRuntimeNodes(descriptor), owner = nodes?.find(node => node.id === nodeId);
  if (nodes !== undefined && owner?.kind !== "child-run" && owner?.kind !== "parallel") throw new Error("delegation-owner-binding-mismatch");
  const leaves = owner?.kind === "child-run" ? [owner] : owner?.kind === "parallel"
    ? owner.branches.flatMap(branch => branch.nodes).flatMap(id => nodes?.filter(node => node.id === id && node.kind === "child-run") ?? []) : undefined;
  const manifests: DelegationManifest[] = [], admittedNodes = new Set<string>();
  for (const { request } of admitted) {
    const invocationCommand = repositories.lifecycleJournal.getCommand(request.invocationCommandId);
    if (invocationCommand === undefined || !("kind" in invocationCommand) || invocationCommand.kind !== "run-lifecycle"
      || invocationCommand.operation !== "delegation-invocation") throw new Error("delegation-invocation-authority-unavailable");
    const invocation = DelegationInvocationRequestSchema.parse(invocationCommand.request);
    const manifest = repositories.delegationManifests.get(invocation.manifestId);
    if (manifest === undefined || invocation.runId !== parent.envelope.runId || admittedNodes.has(invocation.nodeId)) throw new Error("delegation-owner-membership-mismatch");
    admittedNodes.add(invocation.nodeId);
    const leaf = leaves?.find(node => node.id === invocation.nodeId);
    if (leaves !== undefined && leaf?.kind !== "child-run") throw new Error("delegation-owner-membership-mismatch");
    if (leaf?.kind === "child-run" && (invocation.edgeId !== leaf.edgeId || invocation.target.workflowId !== leaf.target.id
      || manifest.cardinality !== leaf.cardinality || manifest.join !== leaf.join
      || canonicalJsonStringify(manifest.policy) !== canonicalJsonStringify(leaf.policy)
      || manifest.inputSchemaHash !== deriveSchemaHash(leaf.target.input, "input")
      || manifest.resultSchemaHash !== deriveSchemaHash(leaf.target.result, "output"))) throw new Error("delegation-manifest-binding-mismatch");
    groupForProjection(repositories, manifest);
    const scope = readDelegationScopeEvidence(repositories, parent, request.scopeEvidence);
    if (sha256Hex(canonicalJsonStringify(valueFreeProtectedData(scope))) !== request.observedScopeDigest) throw new Error("delegation-approval-binding-mismatch");
    manifests.push(manifest);
  }
  for (const leaf of leaves ?? []) {
    if (admittedNodes.has(leaf.id)) continue;
    if (leaf.kind !== "child-run") throw new Error("delegation-owner-membership-mismatch");
    const evidence = repositories.dependencies.continuedEvidence(parent.envelope.runId, leaf.id, leaf.edgeId);
    if (evidence === undefined || evidence.manifest.cardinality !== leaf.cardinality || evidence.manifest.join !== leaf.join
      || canonicalJsonStringify(evidence.manifest.policy) !== canonicalJsonStringify(leaf.policy)
      || evidence.manifest.inputSchemaHash !== deriveSchemaHash(leaf.target.input, "input")
      || evidence.manifest.resultSchemaHash !== deriveSchemaHash(leaf.target.result, "output")) throw new Error("delegation-owner-membership-mismatch");
  }
  const releases = admitted.flatMap(({ command }) => {
    const releaseId = lifecycleCommandId("delegation-release", command.commandId);
    const release = repositories.lifecycleJournal.getCommand(releaseId), released = repositories.lifecycleJournal.findAuditByCommand(releaseId);
    if (release === undefined && released === undefined) return [];
    if (release === undefined || !("kind" in release) || release.kind !== "run-lifecycle" || release.operation !== "requeue"
      || released === undefined || !("kind" in released) || released.kind !== "run-lifecycle" || released.result.kind !== "run"
      || released.result.runId !== parent.envelope.runId || released.result.appliedVersion !== held.expectedVersion + 1
      || canonicalJsonStringify(released.request) !== canonicalJsonStringify(release)) throw new Error("delegation-parent-release-unproved");
    const requeue = CanonicalRequeueRequestSchema.parse(release.request);
    if (requeue.cause !== "recovery" || requeue.runId !== parent.envelope.runId || requeue.expectedVersion !== held.expectedVersion
      || canonicalJsonStringify(requeue.claim) !== canonicalJsonStringify(held.claim)) throw new Error("delegation-parent-release-unproved");
    return [command.commandId];
  });
  const anchor = releases[0];
  if (releases.length !== 1 || anchor === undefined) throw new Error("delegation-parent-release-unproved");
  return { nodeId, admissionCommandId: anchor, claim: held.claim, manifests };
}

export function readDelegationWaitState(repositories: AuthorityRepositories, parent: RunRecord) {
  const runId = parent.envelope.runId;
  const wait = readReleasedDelegation(repositories, parent);
  const continued = wait === undefined && parent.lifecycle.state === "queued" && parent.envelope.continuation !== undefined
    ? repositories.dependencies.groups(runId).filter(({ manifest, group }) => manifest.join !== "none"
      && group.children.some(member => member.attempt === "retry" || member.child.lifecycle.state !== "terminal")) : [];
  if (parent.delegationRefresh !== undefined) authenticateDelegationRefresh(repositories,parent);
  const nodeId = wait?.nodeId ?? continued[0]?.group.invocation.nodeId ?? (parent.lifecycle.state === "queued" ? parent.delegationRefresh?.nodeId : undefined);
  if (nodeId === undefined) return null;
  const readiness = readDelegationReadiness(repositories, runId, parent.cancelRequested === true ? "cancel" : "join");
  return { nodeId, state: readiness.state === "blocked" ? "blocked" as const : "running" as const };
}

export function allowsMultiChildStepOmissions(descriptor: AnyWorkflowDescriptor, target: AnyWorkflowDescriptor,
  omissions: readonly StepOmissionEntry[] | undefined): boolean {
  return (omissions ?? []).every(({ workflow, step, facts }) => {
    if (workflow === undefined) return descriptor.stepOmissions.some(spec => spec.step === step
      && (spec.allowsChildFanOut === true || Object.keys(facts).length === 0 && (spec.stop !== undefined || spec.off === "manual")));
    return workflow !== target.id || (Object.keys(facts).length === 0
      && descriptor.startRows.some(({ target: rowTarget }) => rowTarget?.workflow === target.id && rowTarget.step === step)
      && target.stepOmissions.some(spec => spec.step === step && spec.ownStartOnly !== true
        && spec.off === "manual" && spec.bindInput === undefined
        && spec.form.fields.length === 0 && Object.keys(spec.produces).length === 0));
  });
}

export function lifecycleChildEdge(repositories: AuthorityRepositories, parentRunId: string, childRunId: string): DependencyRecord | undefined {
  if (retainedDelegationManifests(repositories, parentRunId).length > 0) return delegationEdgeForChild(repositories, parentRunId, childRunId);
  const parent = repositories.runs.get(parentRunId), child = repositories.runs.get(childRunId);
  if (parent === undefined || child === undefined) throw new Error("ordinary-tree-child-binding-mismatch");
  assertOrdinaryChild(parent.envelope, child.envelope);
  return undefined;
}
function assertOrdinaryChild(parent: RunRecord["envelope"], child: RunRecord["envelope"]) {
  if (child.parent?.runId !== parent.runId || child.workflow !== parent.workflow
    || child.parent.tracePrefix !== parent.traceId) throw new Error("ordinary-tree-child-binding-mismatch");
}

/** Includes every physical sibling for each requested parent. */
export function readQueueParents(repositories: AuthorityRepositories, envelopes: readonly RunRecord["envelope"][]) {
  const result = new Map<string, QueueParent | null>();
  const memo = repositories.dependencies.snapshotMemo(repositories);
  const parents = new Set(envelopes.flatMap(envelope => envelope.parent === undefined ? [] : [envelope.parent.runId]));
  for (const parentId of parents) {
    let facts = memo?.parents.get(parentId);
    if (facts === undefined) {
      const parent = repositories.runs.get(parentId);
      if (parent === undefined) throw new Error("delegation-parent-unavailable");
      facts = readQueueParentFacts(repositories, parent);
      memo?.parents.set(parentId, facts);
    }
    for (const [runId, fact] of facts) result.set(runId, { ...fact });
  }
  for (const envelope of envelopes) {
    if (envelope.parent === undefined) result.set(envelope.runId, null);
    else if (result.get(envelope.runId)?.runId !== envelope.parent.runId) throw new Error("queue-parent-source-unavailable");
  }
  return result;
}

function readQueueParentFacts(repositories: AuthorityRepositories, parent: RunRecord) {
  const parentId = parent.envelope.runId;
  const result = new Map<string, QueueParent>();
  const manifests = retainedDelegationManifests(repositories, parentId);
  const children = repositories.runs.listChildren(parentId);
  if (manifests.length === 0) {
    for (const child of children) {
      assertOrdinaryChild(parent.envelope, child.envelope);
      result.set(child.envelope.runId, { runId: parentId, visibility: child.envelope.shape === "operation-member" ? "inline" : "linked" });
    }
  } else {
    const edges = new Map<string, DependencyRecord>();
    for (const manifest of manifests) for (const member of groupForProjection(repositories, manifest).children) {
      for (const runId of member.history) edges.set(runId, member.dependency);
    }
    for (const child of children) {
      const edge = edges.get(child.envelope.runId);
      if (edge === undefined || child.envelope.parent?.runId !== parentId || child.envelope.parent.edgeId !== edge.edgeId
        || child.envelope.parent.tracePrefix !== parent.envelope.traceId) throw new Error("delegation-child-membership-unavailable");
      result.set(child.envelope.runId, { runId: parentId, visibility: edge.policy.visibility });
    }
  }
  return result;
}

export function readDelegationReadiness(repositories: AuthorityRepositories, runId: string, intent: "join" | "cancel", visited = new Set<string>()): DelegationReadiness {
  if (visited.has(runId)) throw new Error("delegation-ancestry-cycle");
  const path = new Set(visited).add(runId);
  let result: DelegationReadiness = { state: "ready" };
  const collect = (candidate: DelegationReadiness) => {
    if (candidate.state === "blocked" && result.state !== "blocked" || candidate.state === "waiting" && result.state === "ready") result = candidate;
  };
  const groups = repositories.dependencies.groups(runId,intent === "cancel" ? "retained" : "current");
  if (groups.length === 0) {
    for (const child of repositories.runs.listChildren(runId)) {
      lifecycleChildEdge(repositories, runId, child.envelope.runId);
      if (child.lifecycle.state !== "terminal") collect({ state: "waiting", childRunId: child.envelope.runId });
      collect(readDelegationReadiness(repositories, child.envelope.runId, intent, path));
    }
    return result;
  }
  const members = new Set<string>();
  const resumeEvidence = manualRetryEvidence(repositories, groups);
  let manualResumed = false;
  if (resumeEvidence !== undefined && resumeEvidence.length > 0) {
    const parent = repositories.runs.get(runId);
    if (parent === undefined) throw new Error("delegation-resume-binding-mismatch");
    manualResumed = readAppliedDelegationResume(repositories, parent, resumeEvidence) !== undefined;
  }
  for (const { manifest, group } of groups) {
    const readiness = delegationReadiness(manifest, group.children.map(member => ({ ...member, resumed: manualResumed })), intent);
    for (const child of group.children) for (const runId of child.history) members.add(runId);
    collect(readiness);
    if (intent === "join" && manifest.join !== "none") {
      for (const member of group.children) {
        if (member.child.lifecycle.state === "terminal" && member.child.lifecycle.outcome === "cancelled"
          && delegationCancellationAvailability(repositories, member.child.envelope.runId).state === "unavailable") {
          collect({ state: "blocked", childRunId: member.child.envelope.runId, reason: "child-cancellation-unavailable" });
        }
      }
    }
    if (intent === "cancel" ? manifest.policy.cascadeCancel === "independent" : manifest.join === "none") continue;
    for (const child of group.children) {
      for (const runId of intent === "cancel" ? child.history : [child.child.envelope.runId]) {
        collect(readDelegationReadiness(repositories, runId, intent, path));
      }
    }
  }
  for (const child of repositories.runs.listChildren(runId)) if (!members.has(child.envelope.runId)) delegationGroupForChild(repositories,runId,child.envelope.runId);
  return result;
}

export function readDelegationScopeEvidence(repositories: AuthorityRepositories, parent: RunRecord, references: z.infer<typeof DelegationScopeEvidenceSchema>,
  scopePath = new Set<string>()): ReturnType<typeof readScopeEvidence> {
  return authenticated(repositories, memo => readScopeEvidence(repositories, parent, references, scopePath, memo));
}

/** One memo per read snapshot or top-level authentication, so a group cited by several scope references is authenticated once. */
function readScopeEvidence(repositories: AuthorityRepositories, parent: RunRecord, references: z.infer<typeof DelegationScopeEvidenceSchema>,
  scopePath: Set<string>, memo: DelegationAuthenticationMemo) {
  return references.map(reference => {
    if (reference.kind === "delegation") {
      if (reference.receipt.parentRunId !== parent.envelope.runId || reference.receipt.nodeId !== reference.nodeId) throw new Error("delegation-scope-outcome-mismatch");
      const receipt = delegationDependencyRecord(readInvocationEvidence(repositories, reference.receipt.invocationCommandId, scopePath, reference.receipt, memo));
      if (canonicalJsonStringify(receipt) !== canonicalJsonStringify(reference.receipt)) throw new Error("delegation-scope-outcome-mismatch");
      return { nodeId: reference.nodeId, delegation: receipt };
    }
    if (reference.kind === "gate") {
      const gate = repositories.gateResults.get(`${parent.envelope.runId}:${reference.nodeId}`);
      if (gate === undefined) throw new Error("delegation-approval-source-unavailable");
      return { nodeId: reference.nodeId, gate };
    }
    const checkpoint = repositories.runCheckpoints.listByAttempt(parent.envelope.workflow, parent.envelope.itemId, reference.nodeId, reference.attempt)
      .find(record => record.runId === reference.runId && record.claimGeneration === reference.claimGeneration);
    if (checkpoint === undefined) throw new Error("delegation-approval-source-unavailable");
    return { nodeId: reference.nodeId, checkpoint };
  });
}

export function authenticateCancellationSource(repositories: AuthorityRepositories, run: RunRecord,
  sourceInput: unknown) {
  const source = CancellationSourceSchema.parse(sourceInput);
  const command = repositories.commands.get(source.commandId);
  if (command?.family !== "run" || command.type !== "cancel" || command.target.runId !== source.rootRunId) throw new Error("delegation-cancellation-source-unavailable");
  const audit = authenticateOperatorSource(repositories, command);
  let current = run;
  const visited = new Set<string>();
  while (current.envelope.runId !== source.rootRunId) {
    if (visited.has(current.envelope.runId) || current.envelope.parent === undefined) throw new Error("delegation-cancellation-ancestry-mismatch");
    visited.add(current.envelope.runId);
    const parentId = current.envelope.parent.runId;
    const owning = delegationGroupForChild(repositories,parentId,current.envelope.runId);
    if (owning.manifest.policy.cascadeCancel !== "cascade") throw new Error("delegation-cancellation-policy-mismatch");
    current = owning.group.parent;
  }
  if (audit === undefined) {
    if (current.version !== command.target.expectedVersion) throw new Error("delegation-cancellation-root-version-mismatch");
  } else if (audit.result.state !== "applied" || !audit.versionChanges.some(change => change.target.family === "run" && change.target.runId === source.rootRunId
    && Number(change.before) === Number(command.target.expectedVersion) && change.after === command.target.expectedVersion + 1
    && current.version >= change.after)
    || !audit.result.affectedTargets.some(target => target.family === "run" && target.runId === source.rootRunId)) {
    throw new Error("delegation-cancellation-root-version-mismatch");
  }
  return command;
}

export function delegationCancellationAvailability(repositories: AuthorityRepositories, runId: string) {
  const run = repositories.runs.get(runId);
  if (run?.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "cancelled") throw new Error("delegation-cancellation-run-mismatch");
  const retained = repositories.lifecycleJournal.findCancellation(runId);
  if (retained === undefined) return { state: "unavailable" as const, reason: "source" as const };
  const request = z.object({ cancellationSource: CancellationSourceSchema }).parse(retained.request);
  const source = request.cancellationSource;
  if (repositories.commands.get(source.commandId) === undefined || repositories.commandAudits.findByCommand(source.commandId) === undefined) return { state: "unavailable" as const, reason: "source" as const };
  return { state: "available" as const, outcome: readDelegationCancellation(repositories, runId) };
}

const OPERATOR_CANCEL_REASON = "Cancelled by the operator";

export function readDelegationCancellation(repositories: AuthorityRepositories, runId: string) {
  const run = repositories.runs.get(runId), retained = repositories.lifecycleJournal.findCancellation(runId);
  if (run === undefined || retained === undefined) throw new Error("delegation-child-cancellation-source-unavailable");
  const request = z.object({ commandId: z.string(), runId: z.string(), expectedVersion: z.number(),
    cancellationSource: CancellationSourceSchema }).parse(retained.request);
  const source = authenticateCancellationSource(repositories, run, request.cancellationSource);
  const audit = repositories.lifecycleJournal.findAuditByCommand(retained.commandId), authored = repositories.commandAudits.findByCommand(source.commandId);
  const appliedVersion = audit !== undefined && "kind" in audit && audit.kind === "run-lifecycle" && audit.result.kind === "run" ? audit.result.appliedVersion : undefined;
  if (request.commandId !== lifecycleCommandId("operator-cancel", { commandId: source.commandId, runId })
    || request.runId !== runId || audit === undefined || !("kind" in audit) || audit.kind !== "run-lifecycle"
    || audit.result.kind !== "run" || audit.result.runId !== runId || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(retained)
    || authored?.result.state !== "applied" || authored.result.commandId !== source.commandId || canonicalJsonStringify(authored.request) !== canonicalJsonStringify(source)
    || !authored.versionChanges.some(change => change.target.family === "run" && change.target.runId === runId
      && change.before === request.expectedVersion && change.after === appliedVersion)) throw new Error("delegation-child-cancellation-source-mismatch");
  // The dashboard's Cancel sends no reason; the authenticated command still is the operator's cancel.
  return { cancelledBy: runId === request.cancellationSource.rootRunId ? "operator" as const : "parent" as const, reason: source.reason ?? OPERATOR_CANCEL_REASON };
}

export function delegationEdgeForChild(repositories: AuthorityRepositories, parentRunId: string, childRunId: string) {
  const selected = delegationGroupForChild(repositories,parentRunId,childRunId).group.children.find(member => member.history.some(runId => runId === childRunId));
  if (selected === undefined) throw new Error("delegation-child-membership-unavailable");
  return selected.dependency;
}

export function authenticateDelegationDependency(repositories: AuthorityRepositories, dependencyId: string) {
  const dependency = repositories.dependencies.get(dependencyId);
  const manifest = dependency === undefined ? undefined : repositories.delegationManifests.get(dependency.manifestId);
  if (manifest === undefined) throw new Error("delegation-manifest-unavailable");
  const selected = authenticateDelegationGroup(repositories, manifest).children.find(child => child.dependency.dependencyId === dependencyId);
  if (selected === undefined) throw new Error("delegation-child-membership-unavailable");
  return selected;
}

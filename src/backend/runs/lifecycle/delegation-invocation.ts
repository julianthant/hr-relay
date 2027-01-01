import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import type { z } from "zod";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor, workflowTerminalResultExecution } from "../../../workflow-kit/workflow.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { valueFreeProtectedData } from "../../../models/write-safety/protected-input.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { delegationInvocationCommandId } from "../../../rules/commands/lifecycle-command-id.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { DelegationInvocationRequestSchema, DelegationRefreshRequestSchema } from "../../storage/sqlite/delegation-contracts.js";
import { authenticateOriginalDelegationGroup, currentDelegationManifests, readDelegationScopeEvidence } from "../../storage/sqlite/delegation-authority.js";
import { delegationAccountingExecution } from "../../storage/sqlite/delegation-retry-authority.js";
import { captureDelegationResume, delegationResumeCommandId, readManualDelegationResume } from "../../storage/sqlite/delegation-retry-lineage.js";
import { authenticateDelegationRefresh } from "../../storage/sqlite/delegation-refresh.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { planRetainedDelegation } from "./delegation-planning.js";
import { DelegationManifestIdSchema } from "../../../rules/identity/ids.js";
import type { AdmittedLeaf } from "./delegation-admission.js";
import { authenticateObservationOrigins } from "./delegation-observations.js";
import { reusableDelegationRead } from "./delegation-reuse.js";

export function expectedResumeCommandId(repositories: AuthorityRepositories, runId: string, sourceCommandId: string) {
  const evidence = captureDelegationResume(repositories, runId);
  return evidence === undefined ? undefined : delegationResumeCommandId(sourceCommandId, evidence);
}

type Invocation = z.infer<typeof DelegationInvocationRequestSchema>;
type Prior = { previous: { invocation: Invocation }; original: ReturnType<typeof readDelegationScopeEvidence> };

function hasRefreshedCheckpoint({ repositories, parent, approvals, descriptor }: AdmittedLeaf, { previous, original }: Prior) {
  const refresh = parent.delegationRefresh;
  let refreshedCheckpoint = false;
  if (refresh?.phase === "settled" && previous.invocation.revision?.refreshCommandId !== refresh.commandId) {
    authenticateDelegationRefresh(repositories,parent);
    const command = repositories.lifecycleJournal.getCommand(refresh.commandId);
    if (command === undefined || !("kind" in command) || command.kind !== "run-lifecycle") throw new Error("delegation-refresh-authority-unavailable");
    const root = DelegationRefreshRequestSchema.parse(command.request);
    if (root.phase !== "admit") throw new Error("delegation-refresh-root-mismatch");
    refreshedCheckpoint = approvals.some(entry => {
      if (!("checkpoint" in entry) || entry.checkpoint === undefined) return false;
      const node = descriptorRuntimeNodes(descriptor).find(node => node.id === entry.nodeId);
      const old = original.find(previous => previous.nodeId === entry.nodeId);
      return node?.kind === "task" && node.replay === "always-rerun" && old !== undefined && "checkpoint" in old && old.checkpoint !== undefined
        && entry.checkpoint.runId === parent.envelope.runId && entry.checkpoint.claimGeneration > root.claimGeneration
        && (old.checkpoint.runId !== parent.envelope.runId || old.checkpoint.claimGeneration <= root.claimGeneration);
    });
  }
  return refreshedCheckpoint;
}

function canReuseAccounting({ repositories, parent, approvals, descriptor, context }: AdmittedLeaf, sameScope: boolean) {
  if (readManualDelegationResume(repositories, parent) === undefined) return false;
  const accounting = delegationAccountingExecution(repositories, descriptor, parent);
  if (accounting?.plan.joinNodeId !== context.node.id) return false;
  accounting.assertCurrent();
  for (const entry of approvals) {
    if ("checkpoint" in entry && entry.checkpoint !== undefined && accounting.plan.retain.includes(String(entry.nodeId))) {
      accounting.assertRetained(entry.checkpoint);
    }
  }
  if (!sameScope) throw new RunContinuationRefusedError("delegation-accounting-scope-unavailable");
  return true;
}

function invocationIdentity(leaf: AdmittedLeaf) {
  const { repositories, parent, descriptor, context, approvals, schemaReader } = leaf;
  let invocationCommandId = lifecycleCommandId("delegation-invocation", { runId: parent.envelope.runId, attempt: parent.envelope.attempt, nodeId: context.node.id });
  let retainedInvocation: z.infer<typeof DelegationInvocationRequestSchema> | undefined;
  let revision: z.infer<typeof DelegationInvocationRequestSchema>["revision"];
  const currentManifest = currentDelegationManifests(repositories,parent.envelope.runId).find(manifest => {
    const command = repositories.lifecycleJournal.findDelegationInvocation(manifest.manifestId);
    return command !== undefined && DelegationInvocationRequestSchema.parse(command.request).nodeId === context.node.id;
  });
  if (currentManifest !== undefined) {
    const previous = authenticateOriginalDelegationGroup(repositories,currentManifest);
    const original = readDelegationScopeEvidence(repositories,parent,previous.invocation.scopeEvidence);
    if (sha256Hex(canonicalJsonStringify(valueFreeProtectedData(original))) !== previous.invocation.approvalDigest) throw new Error("delegation-replay-divergent");
    const sameScope = canonicalJsonStringify(original.map(entry => reconfirmedScopeIdentity(repositories,descriptor,entry,schemaReader)))
      === canonicalJsonStringify(approvals.map(entry => reconfirmedScopeIdentity(repositories,descriptor,entry,schemaReader)));
    const refresh = parent.delegationRefresh;
    const refreshedCheckpoint = hasRefreshedCheckpoint(leaf, { previous, original });
    const accountingReuse = canReuseAccounting(leaf, sameScope);
    if (sameScope && (!refreshedCheckpoint || accountingReuse)) {
      retainedInvocation = previous.invocation;
      invocationCommandId = previous.invocation.commandId;
      revision = previous.invocation.revision;
    } else {
      if (refresh?.phase !== "settled" || previous.invocation.revision?.refreshCommandId === refresh.commandId) throw new Error("delegation-replay-divergent");
      authenticateDelegationRefresh(repositories,parent);
      revision = { previousInvocationCommandId: previous.invocation.commandId, refreshCommandId: refresh.commandId,
        settlementCommandId: lifecycleCommandId("delegation-refresh-settle", { rootCommandId: refresh.commandId, retryCommandIds: refresh.retryCommandIds }) };
      invocationCommandId = delegationInvocationCommandId({ runId: parent.envelope.runId, attempt: parent.envelope.attempt, nodeId: context.node.id, revision });
    }
  }
  return { invocationCommandId, retainedInvocation, revision, currentManifest };
}

export function prepareInvocation(leaf: AdmittedLeaf) {
  const { context, target, approvals, freshPlan, schemaReader } = leaf;
  const scopeEvidence = approvals.map(entry => "delegation" in entry ? { kind: "delegation" as const, nodeId: entry.nodeId, receipt: entry.delegation } : "gate" in entry ? { kind: "gate" as const, nodeId: entry.nodeId }
    : { kind: "checkpoint" as const, nodeId: entry.nodeId, runId: entry.checkpoint.runId, attempt: entry.checkpoint.attempt, claimGeneration: entry.checkpoint.claimGeneration });
  const observedScopeDigest = sha256Hex(canonicalJsonStringify(valueFreeProtectedData(approvals)));
  const { invocationCommandId, retainedInvocation, revision, currentManifest } = invocationIdentity(leaf);
  const plan = retainedInvocation === undefined || currentManifest === undefined ? freshPlan
    : planRetainedDelegation(context, target, freshPlan, { manifest: currentManifest, schemaReader });
  const manifestId = DelegationManifestIdSchema.parse(lifecycleCommandId("delegation-manifest",invocationCommandId));
  const reuse = plan.children.map((planned,index) => retainedInvocation?.children[index]?.reuse ?? (revision === undefined || currentManifest === undefined || retainedInvocation !== undefined
    ? undefined : reusableDelegationRead(leaf,currentManifest,planned,target)));
  const invocation = buildInvocation(leaf, { revision, invocationCommandId, manifestId, retainedInvocation, observedScopeDigest, scopeEvidence, plan, reuse });
  return { invocation, plan, reuse, invocationCommandId, manifestId, revision, retainedInvocation, currentManifest, scopeEvidence, observedScopeDigest };
}

function buildInvocation({ parent, context, descriptor, target }: AdmittedLeaf,
  { revision, invocationCommandId, manifestId, retainedInvocation, observedScopeDigest, scopeEvidence, plan, reuse }: {
    revision: Invocation["revision"]; invocationCommandId: string; manifestId: string; retainedInvocation: Invocation | undefined;
    observedScopeDigest: string; scopeEvidence: unknown; plan: AdmittedLeaf["freshPlan"]; reuse: readonly (Invocation["children"][number]["reuse"] | undefined)[];
  }) {
  return DelegationInvocationRequestSchema.parse({ ...(revision === undefined ? {} : { revision }), commandId: invocationCommandId, runId: parent.envelope.runId,
    attempt: parent.envelope.attempt, nodeId: context.node.id, edgeId: context.node.edgeId, manifestId,
    definitionFingerprint: descriptor.contractFingerprint, parentInputDigest: sha256Hex(canonicalJsonStringify(valueFreeProtectedData(parent.input))),
    approvalDigest: retainedInvocation?.approvalDigest ?? observedScopeDigest,
    scopeEvidence: retainedInvocation?.scopeEvidence ?? scopeEvidence,
    target: { workflowId: target.id, descriptorVersion: target.version, contractFingerprint: target.contractFingerprint,
      inputSchemaHash: deriveSchemaHash(target.input, "input"), canonicalInputSchemaHash: deriveSchemaHash(target.canonicalInput, "output"), resultSchemaHash: workflowTerminalResultExecution(target).schemaHash },
    configSnapshotId: parent.envelope.configSnapshotId, configFingerprint: parent.envelope.configFingerprint,
    dryRun: parent.envelope.dryRun, cardinality: plan.cardinality, join: plan.join, policy: plan.policy, planFingerprint: plan.planFingerprint,
    children: plan.children.map(({ childItemId, canonicalInputFingerprint, sourceRecordIds },index) => ({ childItemId, canonicalInputFingerprint,
      ...(reuse[index] === undefined ? {} : { reuse: reuse[index] }),
      ...(sourceRecordIds === undefined ? {} : { sourceRecordIds }) })) });
}

function reconfirmedScopeIdentity(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor, entry: ReturnType<typeof readDelegationScopeEvidence>[number], schemaReader?: EvidenceSchemaReader) {
  if ("gate" in entry || "delegation" in entry) return entry;
  authenticateObservationOrigins(repositories, descriptor, entry.checkpoint, schemaReader);
  const { claimGeneration: _claim, writtenAt: _written, provenance, operationSources, observationOrigins, ...checkpoint } = entry.checkpoint;
  return { nodeId: entry.nodeId, checkpoint: { ...checkpoint,
    provenance: provenance.map(fact => {
      if (fact.source === "operator") return fact;
      const { observedAt: _observed, originalObservedAt: _original, ...identity } = fact;
      return identity;
    }),
    ...(observationOrigins === undefined ? {} : { observationOrigins: observationOrigins.map(({ path, origin }) => {
      const { spanPath: _spanPath, ...producer } = origin;
      return { path, origin: producer };
    }) }),
    ...(operationSources === undefined ? {} : { operationSources: operationSources.map(({ path, identity }) => {
      const { claimGeneration: _generation, taskAttempt: _attempt, logicalSessionId: _logicalSession,
        physicalSessionId: _physicalSession, ...producer } = identity;
      return { path, identity: producer };
    }) }),
  } };
}

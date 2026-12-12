import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { AuthenticatedRunContinuation } from "../../storage/sqlite/run-continuation-delegation.js";
import { authenticateWorkbookReferenceChoice, authenticateWorkbookReferenceExecution } from "../workbooks.js";
import type { z } from "zod";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor, workflowDryRunSupport, workflowTerminalResultExecution } from "../../../workflow-kit/workflow.js";
import { parseCanonicalInputSnapshot } from "../../../models/workflow/canonical-input.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import { assertDelegationReplayMatches, type DelegationPlan } from "../../../models/workflow/delegation.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import type { RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandRecordSchema, RunLifecycleCommandFenceSchema } from "../../../rules/commands/commands.js";
import { DelegationAdmissionRequestSchema } from "../../storage/sqlite/delegation-contracts.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { ChildRunBatchContext, ChildRunContext } from "../../runtime/execution/run-execution-contract.js";
import { resolveInstances } from "../start/plan.js";
import { selectRunSettings } from "../settings/run-settings.js";
import type { CreateRunRequest, RunQueuedPublication, RunRecordServiceDependencies, RunRecoveryOutcome } from "./run-record-service.js";
import { planCanonicalDelegation, planRetainedDelegation } from "./delegation-planning.js";
import { authenticateRootRun } from "../../storage/sqlite/delegation-root-authority.js";
import { delegatedCandidateEligible } from "./run-claim-admission.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import type { RuntimeFlowNode, AnyWorkflowRef } from "../../../models/workflow/graph.js";
import type { OperatorGateResultRecord } from "../../../models/workflow/gates.js";
import { delegationApprovals } from "./delegation-scope.js";
import { prepareInvocation } from "./delegation-invocation.js";
import { admitManifest } from "./delegation-children.js";

export class DelegationConfigUnavailableError extends Error { readonly code = "DELEGATION_CONFIG_UNAVAILABLE";
  constructor(cause: unknown) { super(ERROR_CATALOG.DELEGATION_CONFIG_UNAVAILABLE.text, { cause }); }
}

type Journal = z.infer<typeof RunLifecycleCommandRecordSchema>;
type JournalResult = z.infer<typeof RunLifecycleCommandAuditRecordSchema>["result"];
type Inspection = Readonly<{ state: "new"; command: Journal }> | Readonly<{ state: "divergent" }>
  | Readonly<{ state: "replay"; command: Journal; result: JournalResult }>;
interface AdmissionLifecycle {
  create(request: CreateRunRequest, publication: RunQueuedPublication): RunRecord;
  inspectJournal(repositories: AuthorityRepositories, operation: Journal["operation"], request: unknown,
    fence: z.input<typeof RunLifecycleCommandFenceSchema>): Inspection;
  recordJournal(repositories: AuthorityRepositories, command: Journal, result: JournalResult): void;
  release(request: unknown): RunRecoveryOutcome;
}

export interface AdmissionContext {
  repositories: AuthorityRepositories;
  dependencies: RunRecordServiceDependencies;
  lifecycle: AdmissionLifecycle;
  schemaReader: EvidenceSchemaReader | undefined;
  verifyGate(parent: RunRecord, source: Extract<RuntimeFlowNode, { kind: "gate" }>,
    nodeId: ChildRunContext["node"]["dependsOn"][number], gate: OperatorGateResultRecord): void;
}

export type AdmittedLeaf = ReturnType<typeof prepareLeaf>;

export function admitDelegation(dependencies: RunRecordServiceDependencies, batch: ChildRunBatchContext,
  suppliedPlans: readonly DelegationPlan<AnyWorkflowRef>[], lifecycle: AdmissionLifecycle) {
  batch.signal.throwIfAborted();
  const schemaReader = dependencies.database.runLifecycle.evidenceSchemaHash?.bind(dependencies.database);
  return dependencies.database.withAuthorityTransaction(repositories => {
    const nodes = descriptorRuntimeNodes(batch.descriptor);
    if (!nodes.includes(batch.owner)) throw new Error("delegation-owner-binding-mismatch");
    const leafIds = batch.owner.kind === "child-run" ? [batch.owner.id]
      : batch.owner.branches.flatMap(branch => branch.nodes).filter(id => nodes.some(node => node.id === id && node.kind === "child-run"));
    if (leafIds.length === 0 || new Set(leafIds).size !== leafIds.length || suppliedPlans.length !== leafIds.length || batch.leaves.length !== leafIds.length
      || batch.leaves.some((leaf, index) => leaf.node.id !== leafIds[index] || !nodes.includes(leaf.node))) throw new Error("delegation-owner-membership-mismatch");
    const verifyGate: AdmissionContext["verifyGate"] = (parent, source, nodeId, gate) => {
      const command = repositories.commands.get(gate.commandId), audit = repositories.commandAudits.findByCommand(gate.commandId);
      requireOperator(source);
      if (isWorkbookChoice(command)) {
        authenticateWorkbookReferenceChoice(repositories, parent, gate);
        return;
      }
      if (command?.family !== "gate" || command.type !== "resolve-gate"
        || command.target.runId !== parent.envelope.runId || String(command.target.gateId) !== String(nodeId) || command.target.expectedVersion !== gate.expectedVersion
        || command.requestedBy !== gate.resolvedBy || canonicalJsonStringify(command.payload.result) !== canonicalJsonStringify(gate.result)
        || audit?.result.state !== "applied" || audit.result.commandId !== command.commandId || canonicalJsonStringify(audit.request) !== canonicalJsonStringify(command)) throw new Error("delegation-approval-source-mismatch");
    };
    const admission = { dependencies, repositories, lifecycle, schemaReader, verifyGate };
    const admitted = batch.leaves.map((leaf, index) => admitLeaf(admission, { ...batch, ...leaf }, batch.owner.id, suppliedPlans[index]));
    return settleBatch(admission, batch, admitted);
  });
}

function isWorkbookChoice(command: ReturnType<AuthorityRepositories["commands"]["get"]>) {
  return command?.family === "run" && command.type === "resolve-workbook-reference-row";
}

function requireOperator(source: Extract<RuntimeFlowNode, { kind: "gate" }>) {
  if (source.resolvedBy !== "operator") throw new Error("delegation-approval-source-mismatch");
}

function heldParent(repositories: AuthorityRepositories, context: ChildRunContext, ownerId: string) {
  const parent = repositories.runs.get(context.run.envelope.runId);
  const held = parent === undefined ? undefined : runClaim(parent);
  if (parent === undefined || parent.lifecycle.state !== "running" || parent.lifecycle.currentNodeId !== ownerId
    || parent.version !== context.run.version || parent.cancelRequested === true
    || canonicalJsonStringify(parent) !== canonicalJsonStringify(context.run)
    || held?.workerId !== context.claim.workerId || held.claimGeneration !== context.claim.claimGeneration) throw new Error("delegation-parent-claim-stale");
  const slot = repositories.workerSlots.get(held.workerId);
  if (slot === undefined || slot.retiredAt !== null) throw new Error("delegation-worker-authority-stale");
  return { parent, slot };
}

function resolveTarget({ repositories, dependencies }: AdmissionContext, context: ChildRunContext, ownerId: string) {
  const { parent, slot } = heldParent(repositories, context, ownerId);
  const descriptor = dependencies.resolveDescriptor?.(parent.envelope.workflow);
  const target = dependencies.resolveDescriptor?.(context.node.target.id);
  if (parent.envelope.parent === undefined) authenticateRootRun(repositories, parent);
  else if (!delegatedCandidateEligible(repositories, parent, slot.workflow, dependencies.resolveDescriptor)) {
    throw new Error("delegation-parent-home-authority-unavailable");
  }
  if (descriptor === undefined || target === undefined) throw new Error("delegation-target-unavailable");
  return { parent, descriptor, target };
}

function prepareLeaf(admission: AdmissionContext, context: ChildRunContext, ownerId: string, suppliedPlan: DelegationPlan<AnyWorkflowRef>) {
  const { repositories, schemaReader } = admission;
  const { parent, descriptor, target } = resolveTarget(admission, context, ownerId);
  verifyTarget(context, parent, descriptor, target);
  try { selectRunSettings(repositories, parent.envelope); }
  catch (error) { throw new DelegationConfigUnavailableError(error); }
  if (canonicalJsonStringify(resolveInstances(descriptor, parent.envelope.requestedInstance)) !== canonicalJsonStringify(parent.envelope.resolvedInstance)) throw new Error("delegation-parent-instance-mismatch");
  if (repositories.writeIntents.listAttemptingByItem({ workflowId: parent.envelope.workflow, itemId: parent.envelope.itemId }).length > 0
    || repositories.writeIntents.listByRun(parent.envelope.runId).some(intent => intent.status === "parked")) throw new Error("delegation-write-recovery-required");
  authenticateWorkbookReferenceExecution(repositories, parent);
  const canonicalInput = parseCanonicalInputSnapshot(descriptor.canonicalInput, parent.input.parsed, { owner: { kind: "run-input", id: parent.envelope.runId }, source: parent.input, schemaReader });
  if (canonicalJsonStringify(canonicalInput) !== canonicalJsonStringify(context.scope.input)
    || canonicalJsonStringify(retainedRunProtectedBindings(parent)) !== canonicalJsonStringify(context.scope.protectedInputBindings ?? [])) throw new Error("delegation-scope-input-mismatch");
  const scope = { ...admission, parent, descriptor, context };
  const approvals = delegationApprovals(scope);
  const freshPlan = planCanonicalDelegation(context, target, schemaReader);
  if (canonicalJsonStringify(freshPlan) !== canonicalJsonStringify(suppliedPlan)) throw new Error("delegation-plan-mismatch");
  return { ...scope, approvals, target, canonicalInput, freshPlan };
}

function verifyTarget(context: ChildRunContext, parent: RunRecord, descriptor: AnyWorkflowDescriptor, target: AnyWorkflowDescriptor) {
  if (descriptor !== context.descriptor || descriptor.version !== parent.envelope.descriptorVersion
    || descriptor.contractFingerprint !== parent.envelope.contractFingerprint
    || !descriptorRuntimeNodes(descriptor).includes(context.node)
    || target.id !== context.node.target.id
    || deriveSchemaHash(target.input, "input") !== deriveSchemaHash(context.node.target.input, "input")
    || workflowTerminalResultExecution(target).schemaHash !== deriveSchemaHash(context.node.target.result, "output")) throw new Error("delegation-node-binding-mismatch");
  const dryRunSupport = workflowDryRunSupport(target);
  if (parent.envelope.dryRun && dryRunSupport.state === "unsupported" && dryRunSupport.reason !== "no-transaction-node") throw new Error("delegation-target-dry-run-unsupported");
}

function admitLeaf(admission: AdmissionContext, context: ChildRunContext, ownerId: string, suppliedPlan: DelegationPlan<AnyWorkflowRef>) {
  const leaf = prepareLeaf(admission, context, ownerId, suppliedPlan);
  const { parent, repositories, target, freshPlan, schemaReader } = leaf;
  const reused = parent.envelope.continuation === undefined ? undefined
    : AuthenticatedRunContinuation.authenticate(repositories, parent.envelope).delegation(context.node.id, context.node.edgeId);
  if (reused !== undefined) {
    assertDelegationReplayMatches({ edgeId: reused.edgeId, planFingerprint: reused.manifest.manifestFingerprint },
      planRetainedDelegation(context, target, freshPlan, { manifest: reused.manifest, schemaReader }));
    if ((schemaReader?.({ kind: "delegation-input", id: reused.manifest.manifestId }, reused.manifest, reused.manifest.inputSchemaHash, deriveSchemaHash(context.node.target.input, "input")) ?? reused.manifest.inputSchemaHash) !== deriveSchemaHash(context.node.target.input, "input")
      || (schemaReader?.({ kind: "delegation-result", id: reused.manifest.manifestId }, reused.manifest, reused.manifest.resultSchemaHash, deriveSchemaHash(context.node.target.result, "output")) ?? reused.manifest.resultSchemaHash) !== deriveSchemaHash(context.node.target.result, "output")) throw new Error("delegation-target-contract-mismatch");
    return { state: "reused" as const, evidence: reused };
  }
  const prepared = prepareInvocation(leaf);
  const { plan, invocationCommandId, scopeEvidence, observedScopeDigest } = prepared;
  const manifest = admitManifest(leaf, prepared);
  return { state: "admitted" as const, manifest, plan, member: { state: "admitted" as const, nodeId: context.node.id,
    invocationCommandId, scopeEvidence, observedScopeDigest } };
}

function settleBatch({ repositories, dependencies, lifecycle }: AdmissionContext, batch: ChildRunBatchContext, admitted: ReturnType<typeof admitLeaf>[]) {
  const parent = repositories.runs.get(batch.run.envelope.runId);
  if (parent === undefined || canonicalJsonStringify(parent) !== canonicalJsonStringify(batch.run)) throw new Error("delegation-parent-claim-stale");
  repositories.dependencies.reconcile(parent.envelope.runId, dependencies.clock.now().toISOString());
  const ready = repositories.dependencies.readiness(parent.envelope.runId, "join").state === "ready";
  const admissions = admitted.flatMap(entry => {
    if (entry.state === "reused") return [];
    const request = DelegationAdmissionRequestSchema.parse({
      commandId: lifecycleCommandId("delegation-admission", { invocationCommandId: entry.member.invocationCommandId,
        claimGeneration: batch.claim.claimGeneration, version: parent.version }),
      runId: parent.envelope.runId, expectedVersion: parent.version, claim: batch.claim,
      invocationCommandId: entry.member.invocationCommandId, scopeEvidence: entry.member.scopeEvidence,
      observedScopeDigest: entry.member.observedScopeDigest,
    });
    const admission = lifecycle.inspectJournal(repositories, "delegation-admission", request,
      { kind: "terminal", expectedVersion: parent.version, ...batch.claim });
    if (admission.state === "divergent") throw new Error("delegation-replay-divergent");
    return [{ request, admission }];
  });
  const entries = admitted.map(member => member.state === "reused" ? member : { state: "admitted" as const, manifest: member.manifest, plan: member.plan });
  const anchor = admissions[0];
  if (!ready && anchor === undefined) throw new Error("delegation-release-anchor-unavailable");
  const released = ready ? parent : (() => {
    if (anchor === undefined) throw new Error("delegation-release-anchor-unavailable");
    const outcome = lifecycle.release({ commandId: lifecycleCommandId("delegation-release", anchor.request.commandId), runId: parent.envelope.runId,
      expectedVersion: parent.version, claim: batch.claim, cause: "recovery" });
    if (outcome.state !== "applied" || outcome.run.lifecycle.state !== "queued" || runClaim(outcome.run) !== undefined) throw new Error("delegation-release-refused");
    return outcome.run;
  })();
  const result = { kind: "run" as const, runId: released.envelope.runId, appliedVersion: released.version };
  for (const { admission } of admissions) if (admission.state === "new") lifecycle.recordJournal(repositories, admission.command, result);
  if (ready) return { state: "ready" as const, entries };
  if (anchor === undefined) throw new Error("delegation-release-anchor-unavailable");
  return { state: "released" as const, entries, admissionCommandId: anchor.request.commandId };
}

import type { TaskLogger } from "../../../workflow-kit/task.js";
import { flushSettlementDiagnostics } from "./settlement-diagnostics.js";
import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { z } from "zod";
import { RunRecordSchema, runClaim, type RunRecord } from "../../../models/run/record.js";
import { resolveDelegationEvidenceOutput, readRunPreviewResult, DelegationOutcomePolicyUnsatisfiedError, DelegationTerminalEvidenceSchema, RunResultRecordSchema, type DelegationTerminalEvidence } from "../../../models/run/result.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { parseCanonicalInputSnapshot } from "../../../models/workflow/canonical-input.js";
import { assertDelegationReplayMatches, type DelegationPlan } from "../../../models/workflow/delegation.js";
import { DelegationManifestRefSchema, type AnyWorkflowRef } from "../../../models/workflow/graph.js";
import { OcrPageOutcomeSchema } from "../../../models/workflows/ocr/page-accounting.js";
import { I9SignerOutputSchema } from "../../../models/systems/i9/read-section2-signer.js";
import { I9_LOOKUP_WORKFLOW_ID, isOnboardingI9LookupDelegation } from "../../../models/workflows/i9-lookup/input.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { CommandIdSchema, DelegationManifestIdSchema, RunIdSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { DelegationManifestSchema, type DelegationManifest } from "../../../rules/workflow/dependencies.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { ChildRunBatchContext, ChildRunContext, ChildRunExecutor } from "./run-execution-contract.js";
import { descriptorRuntimeNodes, workflowProjections, workflowTerminalResultExecution, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { planCanonicalDelegation } from "../../runs/lifecycle/delegation-planning.js";
import { resolveInstances } from "../../runs/start/plan.js";

export const DelegationPendingSchema = z.strictObject({
  state: z.literal("delegation-pending"),
  runId: RunIdSchema,
  manifestId: DelegationManifestIdSchema,
  admissionCommandId: CommandIdSchema,
});

export interface DelegationAdmission {
  admitAndRelease(context: ChildRunBatchContext, plans: readonly DelegationPlan<AnyWorkflowRef>[]): Readonly<{
    entries: readonly (Readonly<{ state: "admitted"; manifest: DelegationManifest; plan: DelegationPlan<AnyWorkflowRef> }> | Readonly<{ state: "reused"; evidence: DelegationTerminalEvidence }>)[];
  } & ({ state: "ready" } | { state: "released"; admissionCommandId: string })>;
}

export interface DelegationAuthority {
  readonly runLifecycle?: Readonly<{ evidenceSchemaHash: EvidenceSchemaReader }>;
  readonly authority: Pick<AuthorityRepositories, "delegationManifests" | "dependencies" | "runResults" | "failures">
    & { readonly runs: Pick<AuthorityRepositories["runs"], "get"> };
  withAuthorityReadSnapshot<Result>(read: () => Result): Result;
}

function isSignerLookupEdge(parentWorkflow: string, edgeId: string): boolean {
  return (parentWorkflow === "ocr" && edgeId === "ocr-signers")
    || isOnboardingI9LookupDelegation(parentWorkflow, edgeId, I9_LOOKUP_WORKFLOW_ID);
}

export function assertCurrentSignerEvidence(parentWorkflow: string, evidence: DelegationTerminalEvidence,
  executor: Pick<ChildRunExecutor, "resolveTarget"> | undefined) {
  if (!isSignerLookupEdge(parentWorkflow, evidence.edgeId)) return;
  for (const { run, result } of evidence.children) {
    const { envelope, lifecycle } = run;
    if (envelope.workflow !== I9_LOOKUP_WORKFLOW_ID
      || lifecycle.state !== "terminal" || lifecycle.outcome !== "done") continue;
    const signer = I9SignerOutputSchema.safeParse(result.result.value);
    if (!signer.success || (signer.data.i9Status !== "signed" && signer.data.i9Status !== "unsigned")) continue;
    const target = executor?.resolveTarget?.(envelope.workflow);
    if (target?.id !== envelope.workflow || target.version !== envelope.descriptorVersion
      || target.contractFingerprint !== envelope.contractFingerprint) {
      throw new RunContinuationRefusedError(`${parentWorkflow}-i9-lookup-signer-revision-changed`);
    }
  }
}

export function resolveExecutableChildOutput(evidence: DelegationTerminalEvidence, schema: z.ZodType,
  failures: Pick<AuthorityRepositories["failures"], "get">,
  { parentEdgeId, schemaReader }: Readonly<{ parentEdgeId: string | undefined; schemaReader?: EvidenceSchemaReader }>) {
  const firstFailure = () => {
    for (const { run } of evidence.children) {
      if (run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "failed") continue;
      const failure = run.lifecycle.failureId === undefined ? undefined : failures.get(run.lifecycle.failureId);
      if (failure === undefined || failure.runId !== run.envelope.runId || failure.attempt !== run.envelope.attempt
        || failure.workflowId !== run.envelope.workflow) throw new Error("delegation-child-failure-mismatch");
      return Object.assign(new Error(failure.summary), { code: failure.code });
    }
    return undefined;
  };
  let resolution;
  try {
    resolution = resolveDelegationEvidenceOutput(evidence, schema, schemaReader);
  } catch (error) {
    if (evidence.edgeId === "document-ocr" && error instanceof DelegationOutcomePolicyUnsatisfiedError) throw firstFailure() ?? error;
    throw error;
  }
  if (resolution.kind === "ordinary" && evidence.edgeId === "ocr-pages" && parentEdgeId === "document-ocr") {
    const pages = OcrPageOutcomeSchema.array().parse(resolution.output);
    if (pages.length > 0 && !pages.some(page => page.state === "done" && page.output.extraction.record !== null)) {
      const failure = firstFailure();
      if (failure !== undefined) throw failure;
      const cancelled = pages.find(page => page.state === "cancelled");
      if (cancelled !== undefined) throw Object.assign(new Error(cancelled.reason), { code: "OCR_PAGE_CANCELLED" });
      throw Object.assign(new Error(ERROR_CATALOG.OCR_NO_REVIEWABLE_RECORDS.text), { code: "OCR_NO_REVIEWABLE_RECORDS" });
    }
  }
  return resolution;
}

function withoutHeartbeat(run: RunRecord): string {
  const { version: _version, updatedAt: _updatedAt, lifecycle, ...rest } = run;
  return canonicalJsonStringify({ ...rest, lifecycle: Object.fromEntries(Object.entries(lifecycle).filter(([key]) => key !== "heartbeatAt")) });
}

function assertHeldParent(context: Pick<ChildRunContext, "run" | "claim">, parent: RunRecord): void {
  const held = runClaim(parent);
  if (parent.version < context.run.version || withoutHeartbeat(parent) !== withoutHeartbeat(context.run)
    || parent.cancelRequested === true || held?.workerId !== context.claim.workerId
    || held.claimGeneration !== context.claim.claimGeneration) throw new Error("delegation-parent-claim-stale");
}

function requireRun(authority: DelegationAuthority, runId: string): RunRecord {
  const run = authority.authority.runs.get(runId);
  if (run === undefined) throw new Error("delegation-run-unavailable");
  return RunRecordSchema.parse(run);
}

function assertChildBinding(parent: RunRecord, child: RunRecord, context: ChildRunContext, target: AnyWorkflowDescriptor): void {
  const projected = Object.fromEntries(Object.entries(parent.envelope.requestedInstance ?? {}).filter(([system]) => workflowProjections(target).systems.includes(system)));
  if (child.envelope.runId === parent.envelope.runId || child.envelope.parent?.runId !== parent.envelope.runId
    || child.envelope.parent.edgeId !== context.node.edgeId || child.envelope.parent.tracePrefix !== parent.envelope.traceId
    || child.envelope.workflow !== context.node.target.id || child.envelope.dryRun !== parent.envelope.dryRun
    || child.envelope.configFingerprint !== parent.envelope.configFingerprint || child.envelope.configSnapshotId !== parent.envelope.configSnapshotId
    || canonicalJsonStringify(child.envelope.requestedInstance ?? {}) !== canonicalJsonStringify(projected)
    || canonicalJsonStringify(child.envelope.resolvedInstance) !== canonicalJsonStringify(resolveInstances(target, projected))) {
    throw new Error("delegation-child-binding-mismatch");
  }
}

type Dependencies = Parameters<typeof createDurableChildRunExecutor>[0];

type Admission = ReturnType<DelegationAdmission["admitAndRelease"]>;
type Admitted = Extract<Admission["entries"][number], { state: "admitted" }>;
type Planned = ReturnType<typeof planChildren>[number];

function planChildren(dependencies: Dependencies, batch: ChildRunBatchContext) {
  const { authority } = dependencies;
  return batch.leaves.map(leaf => {
    const context: ChildRunContext = { ...batch, ...leaf };
    const { node } = context;
    if (context.descriptor.id !== context.run.envelope.workflow || context.descriptor.version !== context.run.envelope.descriptorVersion
      || context.descriptor.contractFingerprint !== context.run.envelope.contractFingerprint
      || !descriptorRuntimeNodes(context.descriptor).includes(node)) throw new Error("delegation-node-binding-mismatch");
    const target = dependencies.resolveTarget(node.target.id);
    if (target.id !== node.target.id || deriveSchemaHash(target.input, "input") !== deriveSchemaHash(node.target.input, "input")
      || workflowTerminalResultExecution(target).schemaHash !== deriveSchemaHash(node.target.result, "output")) throw new Error("delegation-target-contract-mismatch");
    const plan = planCanonicalDelegation(context, target, authority.runLifecycle?.evidenceSchemaHash);
    return { context, target, plan };
  });
}

function verifyPlan(manifest: DelegationManifest, plan: Admitted["plan"]) {
  assertDelegationReplayMatches({ edgeId: manifest.edgeId, planFingerprint: manifest.manifestFingerprint }, plan);
  if (manifest.cardinality !== plan.cardinality || manifest.join !== plan.join
    || canonicalJsonStringify(manifest.policy) !== canonicalJsonStringify(plan.policy)
    || canonicalJsonStringify(manifest.children.map(({ childItemId, canonicalInputFingerprint }) => ({ childItemId, canonicalInputFingerprint })))
      !== canonicalJsonStringify(plan.children.map(({ childItemId, canonicalInputFingerprint }) => ({ childItemId, canonicalInputFingerprint })))) {
    throw new Error("delegation-manifest-plan-mismatch");
  }
}

function boundManifest(authority: DelegationAuthority, parent: RunRecord, { node }: ChildRunContext, member: Admitted) {
  const { plan } = member;
  const manifest = DelegationManifestSchema.parse(member.manifest);
  const retained = authority.authority.delegationManifests.get(manifest.manifestId);
  if (retained === undefined || canonicalJsonStringify(retained) !== canonicalJsonStringify(manifest)
    || manifest.parentRunId !== parent.envelope.runId || (authority.runLifecycle?.evidenceSchemaHash({ kind: "delegation-input",
      id: manifest.manifestId }, manifest, manifest.inputSchemaHash, deriveSchemaHash(node.target.input, "input")) ?? manifest.inputSchemaHash) !== deriveSchemaHash(node.target.input, "input")
    || (authority.runLifecycle?.evidenceSchemaHash({ kind: "delegation-result", id: manifest.manifestId }, manifest,
      manifest.resultSchemaHash, deriveSchemaHash(node.target.result, "output")) ?? manifest.resultSchemaHash)
      !== deriveSchemaHash(node.target.result, "output")) throw new Error("delegation-manifest-binding-mismatch");
  verifyPlan(manifest, plan);
  return manifest;
}

function authenticateChildren(authority: DelegationAuthority, parent: RunRecord, { context, target }: Planned, member: Admitted) {
  const { plan } = member;
  const manifest = boundManifest(authority, parent, context, member);
  const authenticated = authority.authority.dependencies.authenticateGroup(manifest);
  const children = authenticated.children.map(({ entry, child, dependency, terminal }, index) => {
    assertChildBinding(parent, child, context, target);
    if (child.envelope.descriptorVersion !== target.version || child.envelope.contractFingerprint !== target.contractFingerprint
      || child.input.ingressSchemaHash !== manifest.inputSchemaHash
      || canonicalJsonStringify(parseCanonicalInputSnapshot(target.canonicalInput, child.input.parsed, { owner: { kind: "run-input",
        id: child.envelope.runId }, source: child.input, schemaReader: authority.runLifecycle?.evidenceSchemaHash }))
        !== canonicalJsonStringify(plan.children[index]?.input)) throw new Error("delegation-child-input-mismatch");
    if (dependency.parentRunId !== parent.envelope.runId || dependency.childRunId !== entry.childRunId
      || dependency.childItemId !== entry.childItemId || child.envelope.itemId !== entry.childItemId
      || dependency.manifestId !== manifest.manifestId || dependency.edgeId !== manifest.edgeId
      || canonicalJsonStringify(dependency.policy) !== canonicalJsonStringify(plan.policy)) throw new Error("delegation-dependency-binding-mismatch");
    return { child, dependency, terminal };
  });
  return { authenticated, children, manifest };
}

function verifyResult(child: RunRecord, parent: RunRecord, manifest: DelegationManifest, result: z.infer<typeof RunResultRecordSchema>) {
  const preview = readRunPreviewResult(result);
  if (result.runId !== child.envelope.runId || result.workflowId !== child.envelope.workflow
    || result.attempt !== child.envelope.attempt || result.descriptorVersion !== child.envelope.descriptorVersion
    || result.contractFingerprint !== child.envelope.contractFingerprint
    || (preview === undefined ? result.resultSchemaHash !== manifest.resultSchemaHash : !child.envelope.dryRun || !parent.envelope.dryRun)
    || child.completion?.kind !== "done" || child.completion.resultDigest !== result.resultDigest
    || result.configFingerprint !== child.envelope.configFingerprint || result.configSnapshotId !== child.envelope.configSnapshotId) {
    throw new Error("delegation-child-result-mismatch");
  }
}

function verifyFailedChild(authority: DelegationAuthority, child: RunRecord, failureId: string | undefined, state: string) {
  if (failureId === undefined) throw new Error("delegation-child-failure-mismatch");
  const failure = authority.authority.failures.get(failureId);
  if (state !== "failed" || failure === undefined || failure.runId !== child.envelope.runId
    || failure.attempt !== child.envelope.attempt || failure.workflowId !== child.envelope.workflow) throw new Error("delegation-child-failure-mismatch");
}

function settledChildren(authority: DelegationAuthority, parent: RunRecord,
  { children, manifest }: ReturnType<typeof authenticateChildren>) {
  return children.map(({ child: currentChild, dependency, terminal }) => {
    const child = terminal?.run ?? currentChild;
    if (child.lifecycle.state !== "terminal") throw new Error("delegation-child-not-terminal");
    const result = RunResultRecordSchema.parse(terminal?.result ?? authority.authority.runResults.get(child.envelope.runId));
    const { outcome } = child.lifecycle;
    switch (outcome) {
      case "done": {
        if (dependency.state !== "satisfied") throw new Error("delegation-dependency-unsettled");
        verifyResult(child, parent, manifest, result);
        return { run: child, result };
      }
      case "failed": {
        verifyFailedChild(authority, child, child.lifecycle.failureId, dependency.state);
        return { run: child, result };
      }
      case "cancelled": {
        if (dependency.state !== "cancelled") throw new Error("delegation-dependency-unsettled");
        const source = authority.authority.dependencies.cancellationOutcome(child.envelope.runId);
        return { run: child, result, cancellation: source };
      }
      case "discarded":
      case "interrupted":
      case "superseded":
        throw new Error("delegation-child-terminal-outcome-unresolved");
      default:
        throw new Error(`delegation-child-terminal-outcome-unresolved: ${String(outcome satisfies never)}`);
    }
  });
}

function pendingRelease(authority: DelegationAuthority, batch: ChildRunBatchContext, planned: Planned[], { parent, admitted }: { parent: RunRecord; admitted: Extract<Admission, { state: "released" }> }) {
  const wait = authority.authority.dependencies.wait(parent.envelope.runId, batch.descriptor);
  const waiting = planned.find(({ context }, index) => context.node.await !== "none" && admitted.entries[index]?.state === "admitted");
  const member = waiting === undefined ? undefined : admitted.entries[planned.indexOf(waiting)];
  const manifest = member?.state === "admitted" ? member.manifest : undefined;
  if (wait?.admissionCommandId !== admitted.admissionCommandId || wait.nodeId !== batch.owner.id
    || manifest === undefined || parent.lifecycle.state !== "queued" || runClaim(parent) !== undefined
    || parent.version <= batch.run.version || Number(parent.claimGeneration) !== Number(batch.claim.claimGeneration)
    || parent.cancelRequested === true || canonicalJsonStringify(parent.envelope) !== canonicalJsonStringify(batch.run.envelope)
    || canonicalJsonStringify(parent.input) !== canonicalJsonStringify(batch.run.input)) throw new Error("delegation-parent-release-unproved");
  return DelegationPendingSchema.parse({ state: "delegation-pending", runId: parent.envelope.runId,
    manifestId: manifest.manifestId, admissionCommandId: admitted.admissionCommandId });
}

function resolveBatch(dependencies: Dependencies, batch: ChildRunBatchContext, planned: Planned[], admitted: Admission) {
  const { authority } = dependencies;
  const parent = requireRun(authority, batch.run.envelope.runId);
  const values: Record<string, unknown> = {};
  for (const [index, childPlan] of planned.entries()) {
    const { context } = childPlan;
    const { node } = context;
    const member = admitted.entries[index];
    if (member?.state === "reused") {
      assertCurrentSignerEvidence(parent.envelope.workflow, member.evidence, dependencies);
      values[node.id] = resolveExecutableChildOutput(member.evidence, node.target.result, authority.authority.failures,
        { parentEdgeId: parent.envelope.parent?.edgeId, schemaReader: authority.runLifecycle?.evidenceSchemaHash }).output;
      continue;
    }
    if (member === undefined) throw new Error("delegation-admission-member-missing");
    const group = authenticateChildren(authority, parent, childPlan, member);
    const { authenticated, children, manifest } = group;
    if (admitted.state === "released") continue;
    assertHeldParent(batch, parent);
    if (node.await === "none") {
      values[node.id] = DelegationManifestRefSchema.parse({ manifestId: manifest.manifestId, edgeId: manifest.edgeId, childCount: children.length });
      continue;
    }
    const settled = settledChildren(authority, parent, group);
    const evidence = DelegationTerminalEvidenceSchema.parse({ state: "delegation-resolved", nodeId: node.id,
      parentRunId: parent.envelope.runId, edgeId: manifest.edgeId, invocationCommandId: authenticated.invocation.commandId,
      manifest, children: settled });
    values[node.id] = resolveExecutableChildOutput(evidence, node.target.result, authority.authority.failures,
      { parentEdgeId: parent.envelope.parent?.edgeId, schemaReader: authority.runLifecycle?.evidenceSchemaHash }).output;
  }
  if (admitted.state === "released") return pendingRelease(authority, batch, planned, { parent, admitted });
  return values;
}

export function createDurableChildRunExecutor(dependencies: Readonly<{
  authority: DelegationAuthority;
  admission: DelegationAdmission;
  readonly diagnostics?: Readonly<{ flush: () => Promise<void>; log: Pick<TaskLogger, "warn"> }>;
  resolveTarget(workflowId: string): AnyWorkflowDescriptor;
}>): ChildRunExecutor {
  const { authority, admission } = dependencies;
  return {
    resolveTarget: workflowId => dependencies.resolveTarget(workflowId),
    verifyRetainedChild(context, evidence) {
      const [planned] = planChildren(dependencies, { ...context, owner: context.node, leaves: [context] });
      if (planned === undefined) throw new Error("delegation-plan-unavailable");
      verifyPlan(evidence.manifest, planned.plan);
      for (const child of evidence.children) assertChildBinding(context.run, child.run, context, planned.target);
    },
    async executeChildRuns(batch) {
      batch.signal.throwIfAborted();
      authority.withAuthorityReadSnapshot(() => assertHeldParent(batch, requireRun(authority, batch.run.envelope.runId)));
      const planned = planChildren(dependencies, batch);
      batch.signal.throwIfAborted();
      const admitted = admission.admitAndRelease(batch, planned.map(({ plan }) => plan));
      if (dependencies.diagnostics !== undefined) await flushSettlementDiagnostics(dependencies.diagnostics.flush, dependencies.diagnostics.log);
      return authority.withAuthorityReadSnapshot(() => resolveBatch(dependencies, batch, planned, admitted));
    },
  };
}

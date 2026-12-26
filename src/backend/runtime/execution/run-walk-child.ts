import { ReadI9CheckRows } from "../../../models/workflows/i9-check-start/read-rows.js";
import { admittedJoinMatches, savedI9Group, type DelegationManifest } from "../../../rules/workflow/dependencies.js";
import { flushSettlementDiagnostics } from "./settlement-diagnostics.js";
import { WorkerLogChannelError } from "../../storage/events/log-mutations.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { z } from "zod";
import { JsonValueSchema, canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { runClaim } from "../../../models/run/record.js";
import { pendingInterruptOf } from "../../../rules/runs/run-interrupt.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { resolveDelegationEvidenceOutput } from "../../../models/run/result.js";
import { lifecycleCommandId, RunLifecycleRefusedError } from "../../runs/lifecycle/run-record-service.js";
import { WorkerSessionClosureUnprovedError } from "../workers/worker-sessions.js";
import { resolveExecutableChildOutput } from "./durable-child-executor.js";
import type { ChildRunRuntimeNode } from "./run-execution-contract.js";
import { DelegationPendingSchema, RunAbandonedError, RunExecutionOutcomeSchema } from "./run-execution-outcome.js";
import type { Walk, Entry } from "./run-walk-state.js";

function childSourceEvidence(walk: Walk, node: ChildRunRuntimeNode) {
  const { accounting } = walk.state;
  const { plan, completedOwnDelegation } = walk.preparedPlan;
  const entry = plan.get(String(node.id));
  if (entry === undefined) throw new Error("delegation-branch-plan-unavailable");
  if (entry.mode === "replay-child"
    && canonicalJsonStringify(completedOwnDelegation(node)) !== canonicalJsonStringify(entry.evidence)) {
    throw new RunContinuationRefusedError("run-gate-resume-child-authority-changed");
  }
  if (entry.mode === "replay-child" && entry.recheck) {
    const { deps, descriptor, claim, getRun, input } = walk.context;
    if (deps.childRuns?.verifyRetainedChild === undefined) throw new RunContinuationRefusedError("recheck-delegation-verifier-unavailable");
    deps.childRuns.verifyRetainedChild({ descriptor, claim, node, run: getRun(), scope: walk.state.scopeFor(node.dependsOn), signal: input.signal }, entry.evidence);
    return entry.evidence;
  }
  if (accounting?.plan.retain.includes(String(node.id)) && entry.mode === "replay-child") return entry.evidence;
  if (accounting?.plan.joinNodeId === node.id) return undefined;
  return continuedChildEvidence(walk, node);
}

function continuedChildEvidence(walk: Walk, node: ChildRunRuntimeNode) {
  const { boundInputIdentity } = walk.context;
  const { scopeFor } = walk.state;
  const { continuationAuthority, sourceScopeFor } = walk.preparedPlan;
  const sourceEvidence = continuationAuthority?.delegation(String(node.id), String(node.edgeId));
  if (sourceEvidence !== undefined) {
    const admitted = continuationAuthority?.delegationScope(String(node.id), String(node.edgeId)) ?? [];
    const original = node.bind(sourceScopeFor(sourceEvidence.parentRunId, node.dependsOn, (_source, dependency) => {
      const entry = admitted.find(row => row.nodeId === dependency);
      return entry !== undefined && "checkpoint" in entry ? entry.checkpoint : undefined;
    }, { conditions: false }));
    const continued = node.bind(scopeFor(node.dependsOn));
    if (boundInputIdentity(original) !== boundInputIdentity(continued)
      || sourceEvidence.manifest.cardinality !== node.cardinality || !admittedJoinMatches(node, sourceEvidence.manifest)
      || sourceEvidence.manifest.inputSchemaHash !== deriveSchemaHash(node.target.input, "input")) throw new RunContinuationRefusedError("run-continuation-child-input-mismatch");
  }
  return sourceEvidence;
}

function recoverWrite(walk: Walk) {
  const { deps, claim, envelope, runId, getRun } = walk.context;
  const unresolved = deps.authority.withAuthorityTransaction?.(repositories =>
    repositories.writeIntents.listAttemptingByItem({ workflowId: envelope.workflow, itemId: envelope.itemId })[0]
      ?? repositories.writeIntents.listByRun(runId).find(intent => intent.status === "parked"));
  if (unresolved !== undefined) {
    const current = getRun();
    const recovery = deps.lifecycle.requeue({ commandId: lifecycleCommandId("delegation-write-recovery", { runId, version: current.version }),
      runId, expectedVersion: current.version, claim, cause: "recovery" });
    if (recovery.state !== "recovery-required" || recovery.writeIntentId !== unresolved.writeIntentId
      || recovery.intentGeneration !== unresolved.generation) throw new Error("delegation-write-recovery-unproved");
    const parked = getRun();
    if (!recovery.parked || parked.lifecycle.state !== "parked-write" || parked.lifecycle.writeIntentId !== unresolved.writeIntentId
      || parked.lifecycle.intentGeneration !== unresolved.generation || runClaim(parked) !== undefined) throw new Error("delegation-write-recovery-unproved");
    const lifecycle = parked.lifecycle;
    return (async () => {
      await flushSettlementDiagnostics(deps.flushDiagnostics, deps.log);
      await deps.sessions.closeAll("parked");
      return RunExecutionOutcomeSchema.parse({ state: "parked-write", runId, writeIntentId: lifecycle.writeIntentId,
        intentGeneration: lifecycle.intentGeneration, code: lifecycle.code });
    })();
  }
}

async function childOutput(walk: Walk, node: ChildRunRuntimeNode, owner: ChildRunRuntimeNode | Extract<RuntimeFlowNode, { kind: "parallel" }>, sourceEvidence: ReturnType<typeof childSourceEvidence>) {
  const { deps, claim, descriptor, envelope, nodes, getRun, input } = walk.context;
  const { scopeFor } = walk.state;
  const { childBatchOutputs } = walk;
  let raw: unknown;
  if (sourceEvidence !== undefined) {
    const resolution = deps.authority.withAuthorityTransaction?.(repositories => resolveExecutableChildOutput(sourceEvidence, node.target.result,
      repositories.failures, { parentEdgeId: envelope.parent?.edgeId, schemaReader: deps.authority.runLifecycle?.evidenceSchemaHash }));
    if (resolution === undefined) throw new Error("delegation-outcome-authority-unavailable");
    raw = resolution.output;
  }
  else if (childBatchOutputs.has(node.id)) raw = childBatchOutputs.get(node.id);
  else {
    const leafIds = owner.kind === "child-run" ? [owner.id] : owner.branches.flatMap(branch => branch.nodes);
    const leaves = leafIds.flatMap(id => {
      const leaf = nodes.find(candidate => candidate.id === id);
      if (leaf?.kind !== "child-run") return [];
      childSourceEvidence(walk, leaf);
      return [{ node: leaf, scope: scopeFor(leaf.dependsOn) }];
    });
    const returned = await deps.childRuns!.executeChildRuns({ descriptor, owner, run: getRun(), claim, leaves, signal: input.signal });
    if (DelegationPendingSchema.safeParse(returned).success) raw = returned;
    else {
      const values = z.record(z.string(), JsonValueSchema).parse(returned);
      for (const [id, value] of Object.entries(values)) childBatchOutputs.set(id, value);
      raw = childBatchOutputs.get(node.id);
    }
  }
  return raw;
}

async function releaseChild(walk: Walk, node: ChildRunRuntimeNode, owner: ChildRunRuntimeNode | Extract<RuntimeFlowNode, { kind: "parallel" }>, pending: { data: z.infer<typeof DelegationPendingSchema> }) {
  const { deps, claim, descriptor, runId, nodes, getRun } = walk.context;
  const released = getRun();
  if (pending.data.runId !== runId || released.lifecycle.state !== "queued" || runClaim(released) !== undefined
    || pendingInterruptOf(released) === "stop-requested" || Number(released.claimGeneration) !== Number(claim.claimGeneration)) throw new Error("delegation-release-unproved");
  const manifest = deps.authority.withAuthorityTransaction?.(repositories => {
    const wait = repositories.dependencies.wait(runId, descriptor);
    if (wait?.admissionCommandId !== pending.data.admissionCommandId || wait.nodeId !== owner.id
      || !wait.manifests.some(manifest => manifest.manifestId === pending.data.manifestId)) throw new Error("delegation-release-authority-unavailable");
    const manifest = repositories.delegationManifests.get(pending.data.manifestId);
    if (manifest === undefined || manifest.parentRunId !== runId || !nodes.some(candidate => candidate.kind === "child-run" && candidate.edgeId === manifest.edgeId
      && (owner.kind === "child-run" ? candidate.id === owner.id : owner.branches.some(branch => branch.nodes.includes(candidate.id))))) throw new Error("delegation-release-manifest-unavailable");
    repositories.dependencies.readiness(runId, "join");
    return manifest;
  });
  if (manifest === undefined || owner.kind === "child-run" && node.await === "none") throw new Error("delegation-release-authority-unavailable");
  await deps.sessions.closeAll("parked");
  return RunExecutionOutcomeSchema.parse({ ...pending.data, state: "yielded-delegation" });
}

function collectedOutput(manifest: DelegationManifest, output: unknown) {
  if (!savedI9Group(manifest)) return output;
  const outcomes = ReadI9CheckRows.input.shape.outcomes.parse(output);
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.state !== "done" || outcome.runId !== manifest.children[index]?.childRunId) continue;
    const { identity, row } = outcome.output;
    if (identity.status === "not-found" && row.foundInUcpath === "Not found in UCPath" && row.ucpathEmplId === "" && row.action === "Shred") row.action = "";
  }
  return outcomes;
}

function settleChild(walk: Walk, node: ChildRunRuntimeNode, entry: Entry, result: { raw: unknown; sourceEvidence: ReturnType<typeof childSourceEvidence> }) {
  const { deps, claim, envelope, runId, getRun, requireOriginalClaim, pauseAtBoundary } = walk.context;
  const { outputs, assertAccounting, childResultEvidence, dryRunSteps, previewOnly } = walk.state;
  const { settleStep, stepFinished } = walk;
  const { raw, sourceEvidence } = result;
  pauseAtBoundary();
  requireOriginalClaim(getRun());
  const resolved = deps.authority.withAuthorityTransaction?.(repositories => {
    assertAccounting();
    deps.lifecycle.assertCurrentExecution({ runId, claim });
    const evidence = sourceEvidence ?? repositories.dependencies.evidence(runId, node.id);
    if (entry.mode === "replay-child" && canonicalJsonStringify(evidence) !== canonicalJsonStringify(entry.evidence))
      throw new RunContinuationRefusedError("run-gate-resume-child-authority-changed");
    const resolution = resolveDelegationEvidenceOutput(evidence, node.target.result, deps.authority.runLifecycle?.evidenceSchemaHash);
    if (canonicalJsonStringify(raw) !== canonicalJsonStringify(resolution.output)) throw new Error("delegation-outcome-value-mismatch");
    return { evidence, resolution };
  });
  if (resolved === undefined) throw new Error("delegation-outcome-authority-unavailable");
  const { evidence, resolution } = resolved;
  childResultEvidence.set(String(node.id), evidence);
  if (resolution.kind === "preview") {
    if (!envelope.dryRun) throw new Error("delegation-preview-dry-run-required");
    previewOnly.add(String(node.id));
    dryRunSteps.set(String(node.id), { nodeId: node.id, state: "delegation-preview" });
    return;
  }
  outputs[String(node.id)] = JsonValueSchema.parse(collectedOutput(evidence.manifest, resolution.output));
  const joinSpanPath = `${envelope.traceId}/${node.id}#join-${evidence.manifest.manifestId}`;
  if (evidence.parentRunId === runId && evidence.manifest.join !== "none" && !stepFinished(joinSpanPath)) {
    settleStep(node, evidence.manifest.children.length === 0 ? walk.CONDITION_SKIP : { outcome: "done" }, joinSpanPath);
  }
}

function mustPropagateChildError(error: unknown) {
  return error instanceof WorkerLogChannelError || error instanceof RunAbandonedError
    || error instanceof WorkerSessionClosureUnprovedError
    || error instanceof RunLifecycleRefusedError && error.outcome.state === "refused" && error.outcome.refusal.reason === "lost";
}

export async function executeChild(walk: Walk, node: ChildRunRuntimeNode, entry: Entry) {
  const { deps, claim, runId, nodes, getRun, input, requireOriginalClaim, transitionTo, runningLifecycle, checkCancellation } = walk.context;
  const { failNode, abortReason } = walk;
  const parallel = nodes.find(candidate => candidate.kind === "parallel"
    && candidate.branches.some(branch => branch.nodes.includes(node.id)));
  const owner = parallel?.kind === "parallel" ? parallel : node;
  await transitionTo(runningLifecycle(owner.id));
  const recovery = entry.mode === "replay-child" && entry.recheck ? undefined : recoverWrite(walk);
  if (recovery !== undefined) return recovery;
  if (deps.childRuns === undefined) {
    return await failNode(owner, undefined, new Error(
      `child-run node "${node.id}" requires the delegation executor seam, which is not wired `
      + "(capability-unavailable); refusing to skip a delegation",
    ));
  }
  try {
    await deps.sessions.closeAll("parked");
    if (input.signal.aborted) throw abortReason(`run ${runId} was aborted before ${node.id}`);
    checkCancellation();
    requireOriginalClaim(getRun());
    const sourceEvidence = childSourceEvidence(walk, node);
    const raw = await childOutput(walk, node, owner, sourceEvidence);
    if (input.signal.aborted) throw abortReason(`run ${runId} was aborted during ${node.id}`);
    const pending = DelegationPendingSchema.safeParse(raw);
    if (pending.success) {
      if (entry.mode === "replay-child") throw new RunContinuationRefusedError("run-gate-resume-child-unsettled");
      return await releaseChild(walk, node, owner, pending);
    }
    settleChild(walk, node, entry, { raw, sourceEvidence });
  } catch (error) {
    if (mustPropagateChildError(error)) throw error;
    if (runClaim(getRun())?.claimGeneration !== claim.claimGeneration) throw error;
    deps.lifecycle.assertCurrentExecution({ runId, claim });
    return await failNode(owner, undefined, error);
  }
}

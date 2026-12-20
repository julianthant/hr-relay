import { readRunCheckpoint, RunContinuationRefusedError, readContinuationGate } from "../../storage/sqlite/run-continuation.js";
import { JsonValueSchema, canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { GateResultRecord } from "../../../models/workflow/gates.js";
import { REFERENCE_CHECK_ID, REFERENCE_LOOKUP_NODE, referenceComparisonForGate } from "../../../models/processing/workbooks/reference-fields.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { auditCheckpointFreshness, CheckpointExpectationSchema, loadCheckpoint, RunCheckpointRecordSchema } from "../../../models/workflow/checkpoint.js";
import { projectTransactionOutcome, type RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { evaluateNodeCondition } from "../../../models/workflow/node-condition.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { runWorkbookReferenceTypeIds } from "../../../models/dashboard/workbooks.js";
import { delegationEvidenceOutput } from "../../../models/run/result.js";
import type { RunExecutionContext, RunExecutionState } from "./run-execution-contract.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { planning, type Planning } from "./run-plan-context.js";
import { rethrowIfOwnerLost } from "../../runs/lifecycle/run-record-service.js";
import { validateReviewCheckpoint } from "../writes/write-sequencer.js";
import { prepareTask } from "./run-plan-task.js";

export type RunExecutionPlan = ReturnType<typeof prepareRunPlan>;
function planGate(p: Planning, node: Extract<RuntimeFlowNode, { kind: "gate" }>, explicit: boolean) {
  const { deps, envelope } = p.context;
  const { outputs, scopeFor } = p.state;
  const { problems, plan } = p;
  const comparison = referenceComparisonForGate(node.id);
  const deferredComparison = comparison === undefined ? undefined : plan.get(comparison);
  const conditionApplies = () => {
    const scope = scopeFor(node.dependsOn);
    const evidence = deferredComparison?.mode === "replay" && comparison !== undefined
      ? { ...scope, outputs: { ...scope.outputs, [comparison]: deferredComparison.record.output.value } } : scope;
    return node.resolvedBy === "operator" && node.when !== undefined && evaluateNodeCondition(node.when, evidence);
  };
  if (node.resolvedBy === "operator" && node.when !== undefined
    && node.dependsOn.every(dependency => outputs[String(dependency)] !== undefined
      || plan.get(String(dependency))?.mode === "skipped-condition" || (dependency === comparison && deferredComparison?.mode === "replay"))
    && !conditionApplies()) {
    if (readContinuationGate(deps.authority.authority, envelope, String(node.id)) !== undefined) {
      problems.push(`inapplicable gate "${node.id}" carries a stored operator result; evidence changed`);
      return;
    }
    plan.set(String(node.id), { mode: "skipped-condition" });
    return;
  }
  const stored = readContinuationGate(deps.authority.authority, envelope, String(node.id));
  if (stored !== undefined) return replayGate(p, node, stored);
  if (explicit) {
    problems.push(`gate "${node.id}" has no stored result; a resume past an unresolved gate is impossible`);
    return;
  }
  p.ancestorRegionOpen = false;
  plan.set(String(node.id), { mode: "execute" });
}

function replayGate(p: Planning, node: Extract<RuntimeFlowNode, { kind: "gate" }>, stored: GateResultRecord) {
  const { deps, initial, envelope, runId } = p.context;
  const { outputs } = p.state;
  const { problems, plan, continuationSources } = p;
  if ((stored.runId !== runId && !envelope.continuation?.gates.some(row => row.runId === stored.runId && row.nodeId === node.id))
    || String(stored.nodeId) !== String(node.id) || (deps.authority.runLifecycle?.evidenceSchemaHash({ kind: "gate-result",
    id: canonicalJsonStringify([stored.runId, stored.gateId]) }, stored, stored.result.schemaHash, deriveSchemaHash(node.result,
    "output")) ?? stored.result.schemaHash) !== deriveSchemaHash(node.result, "output")) throw new Error(`gate "${node.id}" stored result binding changed`);
  if (stored.runId !== runId) {
    const source = continuationSources.find(row => row.envelope.runId === stored.runId);
    if (source === undefined || canonicalJsonStringify(source.input.parsed) !== canonicalJsonStringify(initial.input.parsed)) {
      problems.push(`Completed gate "${node.id}" has incompatible corrected input; continuation refused`);
      return;
    }
  }
  outputs[String(node.id)] = JsonValueSchema.parse(node.result.parse(stored.result.value));
  plan.set(String(node.id), { mode: "replay-gate", record: stored });
}

function planControl(p: Planning, node: RuntimeFlowNode, explicit: boolean) {
  const { deps } = p.context;
  const { outputs } = p.state;
  const { problems, ownGateResume, postWriteReview, plan, completedOwnDelegation } = p;
  if (node.kind === "branch" || node.kind === "parallel") return planBranch(p, node);
  if (explicit && ownGateResume && node.kind === "child-run" && node.await === "terminal") {
    const evidence = completedOwnDelegation(node);
    if (postWriteReview !== undefined) outputs[String(node.id)] = JsonValueSchema.parse(delegationEvidenceOutput(
      evidence, node.target.result, deps.authority.runLifecycle?.evidenceSchemaHash));
    plan.set(String(node.id), { mode: "replay-child", evidence });
    return;
  }
  if (node.kind === "transaction" && postWriteReview !== undefined) return planWrite(p, node);
  if (explicit) {
    problems.push(
      `cannot resume across ${node.kind} node "${node.id}"; its recovery/reuse semantics `
      + "belong to the owning seam and are not a Phase-1 interpreter replay",
    );
    return;
  }
  p.ancestorRegionOpen = false;
  plan.set(String(node.id), { mode: "execute" });
}

function planBranch(p: Planning, node: RuntimeFlowNode) {
  const { outputs, scopeFor } = p.state;
  const { problems, postWriteReview, reviewSkippedBranches, plan } = p;
  if (postWriteReview !== undefined && node.kind === "branch") {
    if (node.dependsOn.some(id => !Object.hasOwn(outputs, id) && plan.get(id)?.mode !== "skipped-condition")) {
      problems.push(`missing settled context for branch "${node.id}" before the reference review`);
      return;
    }
    const selected = node.choose(scopeFor(node.dependsOn));
    if (!Object.hasOwn(node.cases, selected)) throw new RunContinuationRefusedError("run-gate-resume-branch-unavailable");
    const original = p.sourceScopeFor(p.context.runId, [node.id], p.boundAt(postWriteReview));
    if (canonicalJsonStringify(original.outputs[node.id]) !== canonicalJsonStringify({ selected })) {
      throw new RunContinuationRefusedError("run-gate-resume-branch-changed");
    }
    outputs[node.id] = { selected };
    for (const [key, targets] of Object.entries(node.cases)) {
      if (key !== selected) targets.forEach(target => reviewSkippedBranches.add(target));
    }
  }
  plan.set(String(node.id), { mode: "execute" });
}

function planWrite(p: Planning, node: Extract<RuntimeFlowNode, { kind: "transaction" }>) {
  const { deps, descriptor } = p.context;
  const { outputs, checkpointRecords } = p.state;
  const { problems, reviewCheckpoint, plan } = p;
  const checkpoint = reviewCheckpoint(node);
  const loaded = loadCheckpoint(checkpoint, CheckpointExpectationSchema.parse({
    descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
    implFingerprint: taskImplFingerprint(node.commit.uses), outputSchemaHash: deriveSchemaHash(TransactionOutcomeSchema, "output"),
  }), TransactionOutcomeSchema);
  if (!loaded.found) {
    problems.push(`missing settled write "${node.id}" before the reference review: ${loaded.detail}`);
    return;
  }
  if (checkpoint === undefined) throw new Error(`node "${node.id}" checkpoint load reported found, but the repository returned no stored row`);
  const record = checkpoint;
  const run = record.runId === p.context.runId ? p.context.initial : p.continuationSources.find(source => source.envelope.runId === record.runId);
  if (run === undefined || deps.authority.withAuthorityTransaction === undefined) throw new RunContinuationRefusedError("run-continuation-authority-unavailable");
  const scope = p.sourceScopeFor(record.runId, node.dependsOn, p.boundAt(record), { reader: node.id });
  for (const id of node.dependsOn) {
    if (p.context.nodes.some(candidate => candidate.id === id && candidate.kind === "branch")
      && canonicalJsonStringify(scope.outputs[id]) !== canonicalJsonStringify(outputs[id])) {
      throw new RunContinuationRefusedError("run-gate-resume-branch-changed");
    }
  }
  try {
    deps.authority.withAuthorityTransaction(authority => validateReviewCheckpoint({
      authority, ...(deps.authority.runLifecycle === undefined ? {} : { runLifecycle: deps.authority.runLifecycle }),
    }, { descriptor, node, run, claim: p.context.claim, scope, dryRun: false, signal: p.context.input.signal }, record));
  } catch (cause) {
    rethrowIfOwnerLost(cause);
    throw new RunContinuationRefusedError("run-reference-review-write-proof-mismatch", { cause });
  }
  outputs[String(node.id)] = JsonValueSchema.parse(projectTransactionOutcome(node.commit.uses, loaded.output, "Reference review resume",
    { checkpoint: record, schemaReader: deps.authority.runLifecycle?.evidenceSchemaHash }));
  checkpointRecords.set(String(node.id), record);
  plan.set(String(node.id), { mode: "replay", record });
}

function planOmission(p: Planning, node: RuntimeFlowNode) {
  const { initial, descriptor, omissionPlan } = p.context;
  const { plan } = p;
  if (omissionPlan.manual.has(String(node.id))) {
    plan.set(String(node.id), { mode: "manual" });
    return true;
  }
  if (omissionPlan.omitted.has(String(node.id))) {
    plan.set(String(node.id), { mode: "omitted" });
    return true;
  }
  if (node.kind === "child-run" && node.id === REFERENCE_LOOKUP_NODE && descriptor.workbookCheck?.id === REFERENCE_CHECK_ID
    && !runWorkbookReferenceTypeIds(initial.input.workbookReferences).includes(REFERENCE_CHECK_ID)) {
    plan.set(String(node.id), { mode: "skipped-condition" });
    return true;
  }
  if (!omissionPlan.asserted.has(String(node.id))) return false;
  planAssertion(p, node);
  return true;
}

function planAssertion(p: Planning, node: RuntimeFlowNode) {
  const { deps, envelope, runId } = p.context;
  const { outputs, scopeFor } = p.state;
  const { plan } = p;
  if (node.kind === "task" && node.when?.of.from === "input" && !evaluateNodeCondition(node.when, scopeFor(node.dependsOn))) {
    plan.set(String(node.id), { mode: "skipped-condition" });
    return;
  }
  const own = readRunCheckpoint(deps.authority.authority, envelope, String(node.id), true);
  const ownRecord = own === undefined ? undefined : RunCheckpointRecordSchema.parse(own);
  const replay = ownRecord !== undefined
    && ownRecord.assertion !== undefined
    && ownRecord.runId === runId
    && ownRecord.attempt === envelope.attempt
    ? ownRecord
    : undefined;
  plan.set(String(node.id), replay === undefined ? { mode: "asserted" } : { mode: "asserted", replay });
  if (replay !== undefined) outputs[String(node.id)] = JsonValueSchema.parse(replay.output.value);
}

function inRegion(p: Planning, node: RuntimeFlowNode, index: number, retainedAccounting: boolean) {
  const { envelope } = p.context;
  const { startIndex, resolvedResumeGate, ownGateResume, postWriteReview, reviewSkippedBranches, plan } = p;
  const explicit = startIndex !== undefined && envelope.continuation === undefined;
  const inAncestorRegion = retainedAccounting || envelope.continuation !== undefined || (explicit
    ? index < (startIndex ?? 0) || ownGateResume && index === startIndex && node.id === resolvedResumeGate?.nodeId : p.ancestorRegionOpen);
  if (postWriteReview !== undefined && (reviewSkippedBranches.has(node.id) || node.dependsOn.some(id => reviewSkippedBranches.has(id)))) {
    if (p.reviewCheckpoint(node) !== undefined) {
      throw new RunContinuationRefusedError("run-gate-resume-branch-changed");
    }
    reviewSkippedBranches.add(node.id);
    plan.set(String(node.id), { mode: "skipped-branch" });
    return false;
  }
  if (!inAncestorRegion) {
    plan.set(String(node.id), { mode: "execute" });
    return false;
  }
  return true;
}

function planNode(p: Planning, node: RuntimeFlowNode, index: number) {
  const { envelope } = p.context;
  const { accounting } = p.state;
  const { startIndex, payPathRecheckInputs, plan, completedOwnDelegation, publicationRegion } = p;
  if (planOmission(p, node)) return;
  if (publicationRegion.has(String(node.id))) {
    plan.set(String(node.id), { mode: "execute" });
    return;
  }
  const retainedAccounting = accounting?.plan.retain.includes(String(node.id)) === true;
  if (accounting?.plan.recompute.includes(String(node.id))) {
    plan.set(String(node.id), { mode: "execute" });
    return;
  }
  if (retainedAccounting && node.kind === "child-run") {
    plan.set(String(node.id), { mode: "replay-child", evidence: completedOwnDelegation(node) });
    return;
  }
  const explicit = startIndex !== undefined && envelope.continuation === undefined;
  if (!inRegion(p, node, index, retainedAccounting)) return;
  const recheckAncestor = payPathRecheckInputs !== undefined && index < (startIndex ?? 0);
  if (node.kind === "task") return prepareTask(p, node, { explicit, retainedAccounting, recheckAncestor });
  if (node.kind === "gate") return planGate(p, node, explicit);
  planControl(p, node, explicit);
}

function finishPlan(p: Planning) {
  const { descriptor, clock, envelope, runId, nodes, omissionPlan } = p.context;
  const { canonicalInput } = p.state;
  const { problems, startAt, retainedTransaction, injectedByNode, plan, replayedForFreshness } = p;
  for (const nodeId of injectedByNode.keys()) {
    problems.push(
      `injected correction names node "${nodeId}", which this run does not replay from a checkpoint; `
      + "a fresh read supersedes any correction, so the patch is refused rather than silently ignored",
    );
  }

  if (canonicalInput !== undefined) {
    const scheduled = nodes
      .filter((node) => plan.get(String(node.id))?.mode === "execute" && !retainedTransaction(node))
      .map((node) => node.id);
    const firstNode = nodes[0];
    if (firstNode === undefined) throw new Error(`${descriptor.id} declares no nodes`);
    problems.push(...auditCheckpointFreshness({
      workflowId: descriptor.id,
      runId,
      startAt: startAt ?? scheduled[0] ?? firstNode.id,
      nodes,
      replayed: replayedForFreshness,
      scheduled,
      now: clock.now(),
      attempt: envelope.attempt,
      ...(envelope.freshnessOverride === undefined ? {} : { overrides: envelope.freshnessOverride }),
    }));
  }

  for (const refusal of omissionPlan.refusals) {
    problems.push(`step omission refused [${refusal.code}]: ${refusal.message}`);
  }
  const typedSteps = new Set([...omissionPlan.asserted.values()].map(({ step }) => step));
  for (const step of typedSteps) {
    const produced = [...omissionPlan.asserted].filter(([, assertion]) => assertion.step === step).map(([nodeId]) => nodeId);
    if (produced.every((nodeId) => plan.get(nodeId)?.mode === "skipped-condition")) {
      problems.push(`step "${step}" carries typed values, but this input runs none of the nodes they stand for (${produced.join(", ")})`);
    }
  }
}

export function prepareRunPlan(
  context: RunExecutionContext,
  state: RunExecutionState,
  problems: string[],
) {
  const p = planning(context, state, problems);
  for (const [index, node] of context.nodes.entries()) planNode(p, node, index);
  finishPlan(p);
  const { startAt, startIndex, retainedTransaction, patchedInserts, plan, continuationAuthority, memberRetry, boundAt, sourceScopeFor, reachesChild, completedOwnDelegation } = p;
  return {
    plan, patchedInserts, continuationAuthority, memberRetry, boundAt, sourceScopeFor, reachesChild,
    startAt, startIndex, completedOwnDelegation, retainedTransaction,
  };
}

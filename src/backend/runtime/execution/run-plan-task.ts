import { originalCheckpoint, readAttemptOrContinuationCheckpoint, readRunCheckpoint, RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { ReadWorkbookReference } from "../../../models/processing/workbooks/read-reference.js";
import { CompareReferenceFields } from "../../../models/processing/workbooks/reference-fields.js";
import { auditCheckpointFreshness, loadCheckpoint, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { applyCheckpointPatches } from "../checkpoints/checkpoint-patch.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { evaluateNodeCondition } from "../../../models/workflow/node-condition.js";
import type { TaskRuntimeNode } from "./run-execution-contract.js";
import type { Planning } from "./run-plan-context.js";

function requireStoredCheckpoint(stored: RunCheckpointRecord | undefined, nodeId: string): RunCheckpointRecord {
  if (stored === undefined) {
    throw new Error(`node "${nodeId}" checkpoint load reported found, but the repository returned no stored row`);
  }
  return stored;
}

type ReplayFlags = { explicit: boolean; retainedAccounting: boolean; recheckAncestor: boolean };
function planReplay(p: Planning, node: TaskRuntimeNode, record: RunCheckpointRecord, deferred: boolean) {
  const { claim, envelope, runId, instant } = p.context;
  const { outputs, checkpointRecords } = p.state;
  const { problems, injectedByNode, patchedInserts, plan, replayedForFreshness } = p;
  const nodePatches = injectedByNode.get(String(node.id));
  let effective = record;
  if (nodePatches !== undefined && !deferred) {
    injectedByNode.delete(String(node.id));
    try {
      const patched = applyCheckpointPatches({
        replayed: record,
        patches: nodePatches,
        outputSchema: node.uses.output,
        attempt: envelope.attempt,
        claimGeneration: claim.claimGeneration,
        runId,
        writtenAt: instant(),
      });
      effective = patched.record;
      patchedInserts.push(patched.record);
    } catch (error) {
      problems.push(
        `injected correction for node "${node.id}" was refused: `
        + (error instanceof Error ? error.message : String(error)),
      );
      return;
    }
  }
  if (deferred && nodePatches !== undefined) injectedByNode.delete(String(node.id));
  plan.set(String(node.id), { mode: "replay", record: effective, ...(deferred ? { deferred: true,
    ...(nodePatches === undefined ? {} : { patches: nodePatches }) } : {}) });
  if (deferred) return;
  outputs[String(node.id)] = JsonValueSchema.parse(effective.output.value);
  checkpointRecords.set(String(node.id), effective);
  replayedForFreshness.push({
    nodeId: node.id,
    taskId: node.uses.id,
    freshness: node.uses.freshness,
    provenance: effective.provenance,
  });
}

function needsRefresh(p: Planning, node: TaskRuntimeNode, record: RunCheckpointRecord, flags: ReplayFlags) {
  const { descriptor, clock, envelope, runId, nodes } = p.context;
  const { startAt, postWriteReview, pendingCommits } = p;
  const { explicit, retainedAccounting, recheckAncestor } = flags;
  const implicitAncestor = !explicit && envelope.continuation === undefined && !retainedAccounting;
  return !recheckAncestor && postWriteReview === undefined && (node.replay === "always-rerun" || implicitAncestor) && auditCheckpointFreshness({ workflowId: descriptor.id, runId, startAt: startAt ?? node.id, nodes,
    replayed: [{ nodeId: node.id, taskId: node.uses.id, freshness: node.uses.freshness, provenance: record.provenance }],
    scheduled: pendingCommits, now: clock.now(), attempt: envelope.attempt,
    ...(envelope.freshnessOverride === undefined ? {} : { overrides: envelope.freshnessOverride }) }).length > 0;
}

function planCheckpoint(p: Planning, node: TaskRuntimeNode, record: RunCheckpointRecord, flags: ReplayFlags) {
  const { envelope, boundInputIdentity } = p.context;
  const { outputs, scopeFor } = p.state;
  const { problems, plan, boundAt, sourceScopeFor } = p;
  if (needsRefresh(p, node, record, flags)) {
    if (node.replay !== "always-rerun") p.ancestorRegionOpen = false;
    plan.set(String(node.id), { mode: "execute" });
    return;
  }
  const deferred = node.dependsOn.some(dependency => !Object.hasOwn(outputs, String(dependency))
    && plan.get(String(dependency))?.mode !== "skipped-condition");
  if (!deferred && envelope.continuation !== undefined) {
    const original = node.uses.input.parse(node.bind(sourceScopeFor(record.runId, node.dependsOn, boundAt(record))));
    const continued = node.uses.input.parse(node.bind(scopeFor(node.dependsOn)));
    if (boundInputIdentity(original) !== boundInputIdentity(continued)) {
      problems.push(`Completed node "${node.id}" has incompatible corrected input; continuation refused`);
      return;
    }
  }
  planReplay(p, node, record, deferred);
}

function skipTask(p: Planning, node: TaskRuntimeNode) {
  const { outputs, scopeFor } = p.state;
  const { plan } = p;
  let conditionKnown = true;
  for (const dependency of node.dependsOn) {
    const dependencyEntry = plan.get(String(dependency));
    if (dependencyEntry?.mode === "skipped-condition") continue;
    if (dependencyEntry === undefined || dependencyEntry.mode === "execute"
      || dependencyEntry.mode === "asserted" && dependencyEntry.replay === undefined
      || !Object.hasOwn(outputs, String(dependency))) {
      conditionKnown = false;
    }
  }
  if (node.when !== undefined && (conditionKnown || node.when.of.from !== "node")) {

    const condition = evaluateNodeCondition(node.when, scopeFor(node.dependsOn));
    if (!condition) {
      plan.set(String(node.id), { mode: "skipped-condition" });
      return true;
    }
  }
  return false;
}

function readsWorkbookReference(node: RuntimeFlowNode): boolean {
  return node.kind === "task" && (node.uses === CompareReferenceFields || node.uses === ReadWorkbookReference);
}

export function requiresAttemptWorkbookEvidence(node: RuntimeFlowNode, nodes: readonly RuntimeFlowNode[]): boolean {
  if (readsWorkbookReference(node)) return true;
  return node.kind === "task" && node.uses.provenance.default === "derived" && node.uses.subject.kind === "none"
    && (node.uses.providers?.length ?? 0) === 0 && node.uses.artifacts === undefined && node.dryRun === undefined
    && nodes.some(dependency => node.dependsOn.includes(dependency.id) && readsWorkbookReference(dependency));
}

function taskCheckpoint(p: Planning, node: TaskRuntimeNode, flags: ReplayFlags) {
  const { deps, envelope, runId, nodes } = p.context;
  const { postWriteReview, reviewCheckpoint } = p;
  const { retainedAccounting, recheckAncestor } = flags;
  if (postWriteReview !== undefined || recheckAncestor) return reviewCheckpoint(node);
  if (retainedAccounting) return deps.authority.authority.runCheckpoints.listByAttempt(envelope.workflow, envelope.itemId, node.id, envelope.attempt)
    .filter(record => record.runId === runId).at(-1);
  if (requiresAttemptWorkbookEvidence(node, nodes)) {
    return readAttemptOrContinuationCheckpoint(deps.authority.authority, envelope, String(node.id));
  }
  return readRunCheckpoint(deps.authority.authority, envelope, String(node.id), true,
    node.when?.of.from === "reference" ? node.when.of.typeId : undefined);
}

function planTask(p: Planning, node: TaskRuntimeNode, flags: ReplayFlags) {
  const { envelope, labelOf } = p.context;
  const { problems, plan, checkpointExpectation } = p;
  const { explicit, recheckAncestor } = flags;
  const stored = taskCheckpoint(p, node, flags);
  if (refuseRestart(p, node, stored, explicit)) return;
  const load = loadCheckpoint(
    stored,
    checkpointExpectation(node),
    node.uses.output,
  );
  if (flags.retainedAccounting && !load.found) throw new RunContinuationRefusedError("delegation-accounting-upstream-checkpoint-unavailable");
  const storedRecord = load.found ? requireStoredCheckpoint(stored, String(node.id)) : undefined;
  const storedAssertion = storedRecord?.assertion;
  if (storedAssertion !== undefined) {

    if (explicit) {
      problems.push(
        `node "${node.id}" (${labelOf(node)}) latest checkpoint is an operator assertion for omitted step `
        + `"${storedAssertion.step}", and this run does not omit that step; an assertion never replays as an observation`,
      );
      return;
    }
    p.ancestorRegionOpen = false;
    plan.set(String(node.id), { mode: "execute" });
    return;
  }
  if (load.found) return planCheckpoint(p, node, requireStoredCheckpoint(stored, String(node.id)), flags);
  if (explicit || recheckAncestor || envelope.continuation?.checkpoints.some(row => row.nodeId === node.id)) {
    problems.push(
      `missing context "${node.id}" (${labelOf(node)} → ${node.uses.id}) — ${load.reason}: ${load.detail}; `
      + `replay policy is "checkpoint".`,
    );
    return;
  }
  p.ancestorRegionOpen = false;
  plan.set(String(node.id), { mode: "execute" });
}

function refuseRestart(p: Planning, node: TaskRuntimeNode, stored: ReturnType<typeof taskCheckpoint>, explicit: boolean) {
  const { envelope, runId, labelOf } = p.context;
  const { problems, plan } = p;
  if ((envelope.recovery === "restart-from-start" || envelope.sourceBound !== undefined && envelope.continuation === undefined) && stored !== undefined && stored.runId !== runId) {
    if (explicit) {
      problems.push(
        `node "${node.id}" (${labelOf(node)}) cannot be replayed on a restart-from-start attempt; `
        + "a restart owns no explicit start node",
      );
      return true;
    }
    p.ancestorRegionOpen = false;
    plan.set(String(node.id), { mode: "execute" });
    return true;
  }
  return false;
}

export function replaySettledSaveRead(p: Planning, node: RuntimeFlowNode) {
  const { deps, initial, nodes } = p.context;
  const settled = p.settledSave;
  if (node.kind !== "task" || settled === undefined || !settled.node.dependsOn.includes(node.id)
    || nodes.some(other => other !== settled.node && other.dependsOn.includes(node.id))) return false;
  const record = originalCheckpoint(deps.authority.authority, initial, String(node.id), settled.record.claimGeneration);
  if (record === undefined || !loadCheckpoint(record, p.checkpointExpectation(node), node.uses.output).found) {
    p.problems.push(`Committed write "${settled.node.id}" has no matching "${node.id}" checkpoint for its claim; refusing a fresh read after Save`);
    return true;
  }
  if (p.injectedByNode.delete(String(node.id))) {
    p.problems.push(`Committed write "${settled.node.id}" refuses a correction to its verified "${node.id}" checkpoint`);
    return true;
  }
  planCheckpoint(p, node, record, { explicit: false, retainedAccounting: false, recheckAncestor: false });
  return true;
}

export function prepareTask(p: Planning, node: TaskRuntimeNode, flags: ReplayFlags) {
  const { envelope } = p.context;
  const { postWriteReview, plan, memberRetry } = p;
  const { retainedAccounting, recheckAncestor } = flags;
  if (!recheckAncestor && postWriteReview === undefined && node.replay === "always-rerun" && (envelope.continuation === undefined || retainedAccounting || memberRetry !== undefined)) {
    plan.set(String(node.id), { mode: "execute" });
    return;
  }
  if (!skipTask(p, node)) planTask(p, node, flags);
}

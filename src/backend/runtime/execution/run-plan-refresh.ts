import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { auditCheckpointFreshness } from "../../../models/workflow/checkpoint.js";
import type { Planning } from "./run-plan-context.js";

function readsForNextSave({ context: { nodes }, startIndex, plan }: Planning) {
  const needed = new Set<string>(nodes.slice(startIndex).flatMap(node => node.dependsOn));
  for (const node of nodes.slice(0, startIndex).toReversed()) {
    const settled = node.kind === "transaction" || node.kind === "child-run" || plan.get(node.id)?.mode === "asserted";
    if (needed.has(node.id) && !settled) node.dependsOn.forEach(id => needed.add(id));
  }
  return needed;
}

export function writesConfirmedByRecheck({ context, recheck, retainedTransaction }: Planning) {
  return recheck?.active === true && !recheck.refresh ? context.nodes.filter(retainedTransaction).map(node => node.id) : [];
}

function expiredReads(p: Planning) {
  const { descriptor, clock, envelope, runId, nodes } = p.context;
  const scheduled = nodes.filter(node => p.plan.get(node.id)?.mode === "execute" && !p.retainedTransaction(node)).map(node => node.id);
  return new Set<string>(p.replayedForFreshness.filter(read => auditCheckpointFreshness({
    workflowId: descriptor.id, runId, startAt: p.startAt ?? read.nodeId, nodes, replayed: [read], scheduled, settled: writesConfirmedByRecheck(p), now: clock.now(), attempt: envelope.attempt,
    ...(envelope.freshnessOverride === undefined ? {} : { overrides: envelope.freshnessOverride }),
  }).length > 0).map(read => read.nodeId));
}

export function readsToRepeat(p: Planning) {
  if (p.recheck?.active !== true || p.recheck.refresh) return [];
  const expired = expiredReads(p);
  return p.context.nodes.filter(node => node.kind === "task" && node.dryRun === undefined && expired.has(node.id));
}

export function refreshReads(p: Planning) {
  if (p.recheck?.refresh !== true) return;
  const { outputs, checkpointRecords } = p.state;
  const needed = readsForNextSave(p);
  const expired = expiredReads(p);
  const refreshed = new Set<string>();
  for (const node of p.context.nodes.slice(0, p.startIndex)) {
    if (node.kind !== "task" || !needed.has(node.id) || p.plan.get(node.id)?.mode !== "replay") continue;
    if (node.replay !== "always-rerun" && !expired.has(node.id) && !node.dependsOn.some(id => refreshed.has(id))) continue;
    if (node.dryRun === "stop-before-publish") throw new RunContinuationRefusedError("recheck-publication-not-repeatable");
    refreshed.add(node.id);
    p.plan.set(node.id, { mode: "execute" });
    delete outputs[node.id];
    checkpointRecords.delete(node.id);
  }
  p.replayedForFreshness = p.replayedForFreshness.filter(read => needed.has(read.nodeId) && !refreshed.has(read.nodeId));
}

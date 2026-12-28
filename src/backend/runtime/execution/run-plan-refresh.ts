import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { auditCheckpointFreshness } from "../../../models/workflow/checkpoint.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import type { Planning } from "./run-plan-context.js";

export function behindSettledWork(nodes: readonly RuntimeFlowNode[], startIndex: number) {
  return nodes.slice(0, startIndex).some(node => node.kind === "transaction" || node.kind === "child-run" || node.kind === "branch");
}

export function refreshDependency(node: Extract<RuntimeFlowNode, { kind: "task" }>, expired: boolean, refreshed: ReadonlySet<string>) {
  return node.replay === "always-rerun" || expired || node.dependsOn.some(id => refreshed.has(id));
}

export function readsForNextSave(nodes: readonly RuntimeFlowNode[], startIndex: number | undefined, asserted: (id: string) => boolean) {
  const needed = new Set<string>(nodes.slice(startIndex).flatMap(node => node.dependsOn));
  for (const node of nodes.slice(0, startIndex).toReversed()) {
    const settled = node.kind === "transaction" || node.kind === "child-run" || asserted(node.id);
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
  const needed = readsForNextSave(p.context.nodes, p.startIndex, id => p.plan.get(id)?.mode === "asserted");
  const expired = expiredReads(p);
  const refreshed = new Set<string>();
  for (const node of p.context.nodes.slice(0, p.startIndex)) {
    if (node.kind !== "task" || !needed.has(node.id) || p.plan.get(node.id)?.mode !== "replay") continue;
    if (!refreshDependency(node, expired.has(node.id), refreshed)) continue;
    if (node.dryRun === "stop-before-publish") throw new RunContinuationRefusedError("recheck-publication-not-repeatable");
    refreshed.add(node.id);
    p.plan.set(node.id, { mode: "execute" });
    delete outputs[node.id];
    checkpointRecords.delete(node.id);
  }
  p.replayedForFreshness = p.replayedForFreshness.filter(read => needed.has(read.nodeId) && !refreshed.has(read.nodeId));
}

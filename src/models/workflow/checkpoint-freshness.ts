import { NodeIdSchema, type NodeId } from "../../rules/identity/ids.js";
import type { FreshnessPolicy } from "../task/task-contract.js";
import type { FreshnessWalkInput, ReplayedCheckpoint } from "./checkpoint.js";
import type { RuntimeFlowNode } from "./graph.js";

function forwardEdges(nodes: readonly RuntimeFlowNode[]): ReadonlyMap<string, readonly NodeId[]> {
  const edges = new Map<string, NodeId[]>();
  const add = (from: string, to: NodeId): void => {
    const existing = edges.get(from);
    if (existing === undefined) edges.set(from, [to]);
    else if (!existing.includes(to)) existing.push(to);
  };
  for (const node of nodes) {
    for (const dependency of node.dependsOn) add(dependency, node.id);
    addBranchTargets(node, add);
  }
  return edges;
}

function addBranchTargets(node: RuntimeFlowNode, add: (from: string, to: NodeId) => void): void {
  if (node.kind === "branch") {
    for (const targets of Object.values(node.cases)) for (const target of targets) add(node.id, target);
  }
  if (node.kind === "parallel") {
    for (const branch of node.branches) {
      for (const member of branch.nodes) add(node.id, NodeIdSchema.parse(member));
    }
  }
}

export function reachableCommits(
  nodes: readonly RuntimeFlowNode[],
  from: NodeId,
  scheduled: ReadonlySet<string>,
  settled: ReadonlySet<string> = new Set(),
): readonly { readonly nodeId: NodeId; readonly path: readonly NodeId[] }[] {
  const edges = forwardEdges(nodes);
  const byId = new Map(nodes.map((node) => [String(node.id), node]));
  const seen = new Set<string>([String(from)]);
  const queue: { nodeId: NodeId; path: readonly NodeId[] }[] = [{ nodeId: from, path: [from] }];
  const found: { nodeId: NodeId; path: readonly NodeId[] }[] = [];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const next of edges.get(String(current.nodeId)) ?? []) {
      if (seen.has(String(next))) continue;
      seen.add(String(next));
      const path = [...current.path, next];
      const node = byId.get(String(next));
      if (node?.kind === "transaction" && scheduled.has(String(next))) found.push({ nodeId: next, path });
      if (!settled.has(String(next))) queue.push({ nodeId: next, path });
    }
  }
  return found;
}

function freshnessLimitMs(policy: FreshnessPolicy, path: string): number {
  const override = policy.byField?.find((rule) => rule.path === path);
  return override?.maxAgeMs ?? policy.defaultMaxAgeMs;
}

function overrideAllowed(policy: FreshnessPolicy, path: string): boolean {
  const rule = policy.byField?.find((entry) => entry.path === path);
  return (rule?.override ?? policy.defaultOverride) === "audited";
}

export function resolveFreshnessBound(
  policy: FreshnessPolicy,
  path: string,
): { readonly maxAgeMs: number; readonly override: "forbidden" | "audited" } {
  return {
    maxAgeMs: freshnessLimitMs(policy, path),
    override: overrideAllowed(policy, path) ? "audited" : "forbidden",
  };
}

function formatAge(ms: number): string {
  const totalMinutes = Math.floor(ms / 60_000);
  return `${String(Math.floor(totalMinutes / 60))}h${String(totalMinutes % 60).padStart(2, "0")}m`;
}

export function auditCheckpointFreshness(input: FreshnessWalkInput): readonly string[] {
  const scheduled = new Set(input.scheduled.map(String));
  const settled = new Set(input.settled?.map(String));
  const violations: string[] = [];
  for (const checkpoint of input.replayed) {
    const sinks = reachableCommits(input.nodes, checkpoint.nodeId, scheduled, settled);
    if (sinks.length === 0) continue;
    auditReplay(input, checkpoint, sinks, violations);
  }
  return violations;
}

function auditReplay(
  input: FreshnessWalkInput,
  checkpoint: ReplayedCheckpoint,
  sinks: ReturnType<typeof reachableCommits>,
  violations: string[],
): void {
  for (const fact of checkpoint.provenance) {
    const limit = freshnessLimitMs(checkpoint.freshness, fact.path);
    if (!Number.isFinite(limit)) continue;
    const observed = fact.source === "derived" ? fact.originalObservedAt : fact.observedAt;
    const age = input.now.getTime() - Date.parse(observed);
    if (age <= limit) continue;
    const covered = input.overrides?.some((override) =>
      override.nodeId === checkpoint.nodeId
      && override.validForAttempt === input.attempt
      && override.fieldPaths.includes(fact.path));
    if (covered === true) {
      if (!overrideAllowed(checkpoint.freshness, fact.path)) {
        violations.push(
          `CheckpointFreshnessError: ${input.workflowId} run ${input.runId}: field "${fact.path}" of `
          + `checkpoint "${checkpoint.nodeId}" (${checkpoint.taskId}) is override:"forbidden" and must be re-read; `
          + `an operator confirmation cannot authorize it.`,
        );
      }
      continue;
    }
    for (const sink of sinks) {
      violations.push(
        `CheckpointFreshnessError: ${input.workflowId} run ${input.runId}, start at "${input.startAt}":\n`
        + `  checkpoint "${checkpoint.nodeId}" (${checkpoint.taskId}) field "${fact.path}" captured ${observed}\n`
        + `  (age ${formatAge(age)}, freshness limit ${String(limit)}ms) feeds commit node "${sink.nodeId}"\n`
        + `  in this run — via ${sink.path.join(" → ")}.\n`
        + `Fix: re-run "${checkpoint.nodeId}" (start there, or mark it always-rerun for this resume),\n`
        + `  or confirm an operator freshness override (recorded, single-resume scope).`,
      );
    }
  }
}

export function assertCheckpointFreshness(input: FreshnessWalkInput): void {
  const violations = auditCheckpointFreshness(input);
  if (violations.length > 0) throw new Error(violations.join("\n\n"));
}

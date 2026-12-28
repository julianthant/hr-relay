import { timelineCheckpointReference } from "../../../models/events/timeline.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { runWorkbookReferenceTypeIds } from "../../../models/dashboard/workbooks.js";
import { REFERENCE_CHECK_ID, REFERENCE_LOOKUP_NODE } from "../../../models/processing/workbooks/reference-fields.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify, type JsonValue } from "../../../rules/validation/canonical-json.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { taskSpanPath } from "../../logs/span-emitter.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { originalCheckpoint, readContinuationGate, matchesGateSettlement } from "../../storage/sqlite/run-continuation.js";
import { AuthenticatedRunContinuation } from "../../storage/sqlite/run-continuation-delegation.js";

type Walk = { repositories: AuthorityRepositories; run: RunRecord; generation: number; descriptor: AnyWorkflowDescriptor };
type Branch = Extract<RuntimeFlowNode, { kind: "branch" }>;

function replayedValue({ repositories, run, generation }: Walk, nodeId: string) {
  const { runId, workflow, attempt } = run.envelope;
  const event = repositories.timelineEvents.get(lifecycleCommandId("timeline-checkpoint-replayed", { runId, nodeId, claimGeneration: generation }));
  const payload = event?.payload;
  if (event?.source.kind !== "native" || payload?.kind !== "checkpoint-replayed" || payload.runId !== runId
    || payload.workflow !== workflow || payload.attempt !== attempt || payload.claimGeneration !== generation) return undefined;
  const record = originalCheckpoint(repositories, run, nodeId, generation - 1);
  if (!record || canonicalJsonStringify(timelineCheckpointReference(record)) !== canonicalJsonStringify(payload.checkpoint)) return undefined;
  return record.output.value;
}

function finishedControl(walk: Walk, node: RuntimeFlowNode) {
  const { run, generation, repositories } = walk;
  const { runId, traceId, attempt } = run.envelope;
  const execution = taskSpanPath(traceId, node.id, 1, generation);
  const rows = repositories.runStateFacts.list(runId);
  const claims = rows.filter(row => row.fact.kind === "claimed");
  const start = claims[generation - 1];
  if (!start) return false;
  const next = claims[generation];
  const facts = rows.filter(row => row.runId === runId && row.cursor > start.cursor && (!next || row.cursor < next.cursor)
    && "execution" in row.fact && row.fact.attempt === attempt && row.fact.execution === execution);
  const end = facts[1]?.fact;
  return facts.length === 2 && facts[0]?.fact.kind === "step-started" && end?.kind === "step-finished" && end.outcome === "done";
}

function branchPath(walk: Walk, node: Branch, skipped: Set<string>) {
  const { run } = walk;
  if (!finishedControl(walk, node)) return false;
  const outputs: Record<string, JsonValue> = {};
  for (const id of node.dependsOn) {
    const value = replayedValue(walk, id);
    if (value === undefined) return false;
    outputs[id] = value;
  }
  const selected = node.choose({ input: run.input.parsed.value, outputs, references: runWorkbookReferenceTypeIds(run.input.workbookReferences) });
  if (!Object.hasOwn(node.cases, selected)) return false;
  for (const [key, targets] of Object.entries(node.cases)) {
    if (key !== selected) targets.forEach(id => skipped.add(id));
  }
  return true;
}

function retainedChild({ repositories, run }: Walk, node: Extract<RuntimeFlowNode, { kind: "child-run" }>) {
  if (node.await !== "terminal") return false;
  const { runId, traceId, attempt } = run.envelope;
  const evidence = AuthenticatedRunContinuation.authenticate(repositories, run.envelope).dependency(node.id, node.edgeId);
  if (!evidence || evidence.parentRunId !== runId || evidence.manifest.join !== node.join || evidence.manifest.cardinality !== node.cardinality
    || canonicalJsonStringify(evidence.manifest.policy) !== canonicalJsonStringify(node.policy)
    || evidence.children.some(child => child.run.envelope.workflow !== node.target.id || child.run.envelope.dryRun)) return false;
  const execution = `${traceId}/${node.id}#join-${evidence.manifest.manifestId}`;
  return repositories.runStateFacts.list(runId).some(({ fact }) => fact.kind === "step-finished" && fact.attempt === attempt
    && fact.execution === execution && fact.outcome === (evidence.manifest.children.length ? "done" : "skipped"));
}

function unboundLookup({ descriptor, run }: Walk, node: RuntimeFlowNode) {
  return node.id === REFERENCE_LOOKUP_NODE && descriptor.workbookCheck?.id === REFERENCE_CHECK_ID
    && !runWorkbookReferenceTypeIds(run.input.workbookReferences).includes(REFERENCE_CHECK_ID);
}

function prerequisite(walk: Walk, node: RuntimeFlowNode, skipped: Set<string>) {
  if (node.kind === "branch") return branchPath(walk, node, skipped) ? node.id : undefined;
  if (node.kind === "parallel") return finishedControl(walk, node) ? node.id : undefined;
  if (node.kind !== "child-run" || !retainedChild(walk, node)) return undefined;
  const nodes = descriptorRuntimeNodes(walk.descriptor);
  return nodes.find(candidate => candidate.kind === "parallel" && candidate.branches.some(branch => branch.nodes.includes(node.id)))?.id ?? node.id;
}

function retainedTarget(walk: Walk, write: RuntimeFlowNode) {
  const { run, repositories, descriptor } = walk;
  return write.dependsOn.every(id => {
    const node = descriptorRuntimeNodes(descriptor).find(candidate => candidate.id === id);
    if (node?.kind === "task") return replayedValue(walk, id) !== undefined;
    if (node?.kind !== "gate") return node !== undefined;
    const gate = readContinuationGate(repositories, run.envelope, id);
    return gate !== undefined && matchesGateSettlement(repositories, run, gate);
  });
}

function requiresTransition(walk: Walk, node: RuntimeFlowNode) {
  return node.kind === "branch" || node.kind === "parallel" || node.kind === "child-run" && !unboundLookup(walk, node);
}

function checkPrefix(walk: Walk, observed: readonly string[]) {
  const { descriptor, run } = walk;
  const nodes = descriptorRuntimeNodes(descriptor);
  const target = nodes.findIndex(node => node.id === run.envelope.startAt && node.kind === "transaction");
  if (target < 0) return false;
  const skipped = new Set<string>();
  let index = 0;
  for (const node of nodes.slice(0, target)) {
    if (skipped.has(node.id) || node.dependsOn.some(id => skipped.has(id))) {
      skipped.add(node.id);
      continue;
    }
    if (!requiresTransition(walk, node)) continue;
    if (observed[index++] !== prerequisite(walk, node, skipped)) return false;
    if (index === observed.length) break;
  }
  const write = nodes[target];
  if (!write || skipped.has(write.id) || write.dependsOn.some(id => skipped.has(id))) return false;
  if (index === observed.length) return true;
  return index + 1 === observed.length && observed[index] === write.id && retainedTarget(walk, write);
}

export function provedCheckPrefix(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined,
  { generation, nodes }: { generation: number; nodes: readonly string[] }) {
  if (!nodes.length) return true;
  if (!descriptor || descriptor.id !== run.envelope.workflow || descriptor.version !== run.envelope.descriptorVersion
    || descriptor.contractFingerprint !== run.envelope.contractFingerprint) return false;
  return checkPrefix({ repositories, run, descriptor, generation }, nodes);
}

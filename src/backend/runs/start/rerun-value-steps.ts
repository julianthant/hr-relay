import { descriptorRuntimeNodes, workflowDelegatedDescriptor, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { RerunValuesSnapshot } from "../../../models/dashboard/rerun-values.js";
import { NodeIdSchema } from "../../../rules/identity/ids.js";
import { DelegationOutcomePolicyUnsatisfiedError, readRunPreviewResult, resolveDelegationEvidenceOutput } from "../../../models/run/result.js";
import { currentDelegationManifests } from "../../storage/sqlite/delegation-authority.js";
import { DelegationInvocationRequestSchema } from "../../storage/sqlite/delegation-contracts.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";
import { refuse, type RerunValuesDependencies, type ValueSource } from "./rerun-value-source.js";

export type NodeFact = RerunValuesSnapshot["steps"][number]["nodes"][number];
type StepFact = RerunValuesSnapshot["steps"][number];
type Execution = ReturnType<NonNullable<RerunValuesDependencies["executions"]>>[number];
const ADVANCE = { unfinished: 0, failed: 1, completed: 2 } as const;

function uncheckpointedFact(node: RuntimeFlowNode, run: RunRecord, observed: Execution | undefined): NodeFact {
  return node.kind === "task" && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "interrupted"
    && observed?.outcome === "done" && observed.attempt === run.envelope.attempt
    ? { nodeId: node.id, state: "completed", reason: "completed-execution" }
    : { nodeId: node.id, state: "unfinished", reason: "not-recorded" };
}
function advance(fact: NodeFact): number {
  if (fact.reason === "step-omitted" || fact.reason === "operator-asserted") return 1.5;
  return fact.reason === "condition-skipped" ? 0.5 : ADVANCE[fact.state];
}
function omissionFact(descriptor: AnyWorkflowDescriptor, run: RunRecord, node: RuntimeFlowNode, checkpoint: RunCheckpointRecord | undefined): NodeFact | undefined {
  if (checkpoint?.assertion !== undefined) return { nodeId: node.id, state: "unfinished", reason: "operator-asserted" };
  const omitted = run.envelope.stepOmissions?.some(({ workflow, step }) => workflow === undefined
    && descriptor.stepOmissions.find((spec) => spec.step === step)?.skips?.includes(String(node.id)) === true);
  return omitted === true ? { nodeId: node.id, state: "unfinished", reason: "step-omitted" } : undefined;
}
function childWorkflows(descriptor: AnyWorkflowDescriptor): readonly string[] {
  return [...new Set(descriptor.startRows.flatMap(({ members }) => members.flatMap(({ workflow }) => workflow === undefined ? [] : [workflow])))];
}
function delegationSettled(repositories: AuthorityDatabase["authority"], runId: string, node: RuntimeFlowNode): boolean {
  if (node.kind !== "child-run") return false;
  try {
    const invoked = currentDelegationManifests(repositories, runId).filter((manifest) =>
      DelegationInvocationRequestSchema.parse(repositories.lifecycleJournal.findDelegationInvocation(manifest.manifestId)?.request).nodeId === node.id);
    const [manifest] = invoked;
    if (manifest === undefined) return false;
    if (manifest.join !== "none" && repositories.dependencies.members(manifest.manifestId)
      .some((member) => (member.terminal?.run ?? member.child).lifecycle.state !== "terminal")) return false;
    return delegationJoin(repositories.dependencies.evidence(runId, String(node.id)), node.target.result) === "satisfied";
  } catch { refuse("source-invalid"); }
}
function delegationJoin(...args: Parameters<typeof resolveDelegationEvidenceOutput>): "satisfied" | "unsatisfied" {
  try {
    resolveDelegationEvidenceOutput(...args);
    return "satisfied";
  } catch (error) {
    if (error instanceof DelegationOutcomePolicyUnsatisfiedError) return "unsatisfied";
    throw error;
  }
}

function preparedBySpan(repositories: AuthorityDatabase["authority"], run: RunRecord, nodes: readonly RuntimeFlowNode[]): ReadonlySet<string> {
  const prefixes = new Map(nodes.flatMap((node) => node.kind === "transaction" ? [[`${run.envelope.traceId}/${String(node.id)}/prepare#`, String(node.id)] as const] : []));
  const prepared = new Set<string>();
  if (prefixes.size === 0) return prepared;
  for (const { fact } of repositories.runStateFacts.list(run.envelope.runId)) {
    if (fact.kind !== "step-finished" || fact.outcome !== "done") continue;
    for (const [prefix, nodeId] of prefixes) if (fact.execution.startsWith(prefix)) prepared.add(nodeId);
  }
  return prepared;
}

function unitKey(nodeId: string, phase?: "prepare" | "commit"): string { return phase === undefined ? nodeId : `${nodeId}#${phase}`; }

function childEvidence(repositories: AuthorityDatabase["authority"], descriptor: AnyWorkflowDescriptor, run: RunRecord) {
  if (run.envelope.descriptorVersion !== descriptor.version || run.envelope.contractFingerprint !== descriptor.contractFingerprint) return undefined;
  const runId = run.envelope.runId;
  const checkpoints = new Map(repositories.runCheckpoints.listByItem(descriptor.id, run.envelope.itemId)
    .filter((checkpoint) => checkpoint.runId === runId).map((checkpoint) => [checkpoint.nodeId, checkpoint]));
  const gates = new Set(repositories.gateResults.listByRun(runId).map(({ gateId }) => String(gateId)));
  const failureId = run.lifecycle.state === "terminal" ? run.lifecycle.failureId : undefined;
  const failed = failureId === undefined ? undefined : repositories.failures.listByRun(runId).find((failure) => failure.failureId === failureId)?.nodeId;
  const intents = repositories.writeIntents.listByRun(runId);
  const result = repositories.runResults.get(runId);
  const previews = new Map((result === undefined ? undefined : readRunPreviewResult(result))?.steps
    .flatMap((step) => step.state === "transaction-preview" ? [[String(step.nodeId), step.preview.outcome.state] as const] : []));
  const nodes = descriptorRuntimeNodes(descriptor);
  const preparedSpans = preparedBySpan(repositories, run, nodes);
  return { checkpoints, gates, failed, intents, previews, nodes, preparedSpans, runId };
}

type ChildEvidence = NonNullable<ReturnType<typeof childEvidence>>;

function transactionFacts(evidence: ChildEvidence, run: RunRecord, node: Extract<RuntimeFlowNode, { kind: "transaction" }>, facts: Map<string, NodeFact>) {
  const { runId, checkpoints, intents, previews, preparedSpans, failed } = evidence;
  const nodeId = String(node.id), checkpoint = checkpoints.get(node.id);
  const preparePath = `${run.envelope.traceId}/${nodeId}/prepare`;
  const nodeIntents = intents.filter((intent) => intent.status !== "observed-present" && intent.runId === runId
    && intent.taskId === node.commit.uses.id && intent.bindingProof.afterPrepareSpanPath === preparePath);
  const settled = checkpoint !== undefined || nodeIntents.some(({ status }) => status === "committed") || previews.get(nodeId) === "already-present";
  const previewed = previews.get(nodeId) === "would-prepare";
  const prepared = settled || previewed || nodeIntents.length > 0 || preparedSpans.has(nodeId);
  const disposition = () => {
    const prepare: Pick<NodeFact, "state" | "reason"> = settled ? { state: "completed", reason: checkpoint !== undefined ? "checkpoint" : previews.has(nodeId) ? "already-present" : "settled-transaction" }
      : prepared ? { state: "completed", reason: previewed ? "previewed" : "prepared" }
        : failed === nodeId ? { state: "failed", reason: "failure" } : { state: "unfinished", reason: "not-recorded" };
    const commit: Pick<NodeFact, "state" | "reason"> = settled ? prepare
      : failed === nodeId && prepared ? { state: "failed", reason: "failure" } : { state: "unfinished", reason: "not-recorded" };
    return { prepare, commit };
  };
  const { prepare, commit } = disposition();
  facts.set(unitKey(nodeId, "prepare"), { nodeId: node.id, phase: "prepare", ...prepare });
  facts.set(unitKey(nodeId, "commit"), { nodeId: node.id, phase: "commit", ...commit });
}

function childUnitFacts(repositories: AuthorityDatabase["authority"], descriptor: AnyWorkflowDescriptor, run: RunRecord,
  executions: ReturnType<NonNullable<RerunValuesDependencies["executions"]>>): ReadonlyMap<string, NodeFact> {
  const evidence = childEvidence(repositories, descriptor, run);
  if (evidence === undefined) return new Map();
  const { nodes, checkpoints, gates, failed, runId } = evidence;
  const facts = new Map<string, NodeFact>();
  for (const node of nodes) {
    const nodeId = String(node.id), checkpoint = checkpoints.get(node.id);
    const omission = omissionFact(descriptor, run, node, checkpoint);
    if (omission !== undefined) {
      if (node.kind === "transaction") {
        facts.set(unitKey(nodeId, "prepare"), { ...omission, phase: "prepare" });
        facts.set(unitKey(nodeId, "commit"), { ...omission, phase: "commit" });
      } else facts.set(nodeId, omission);
      continue;
    }
    if (node.kind === "transaction") {
      transactionFacts(evidence, run, node, facts);
      continue;
    }
    const observed = executions.filter((execution) => String(execution.nodeId) === nodeId).sort((a, b) =>
      a.attempt - b.attempt || (a.startedAt ?? a.endedAt ?? "").localeCompare(b.startedAt ?? b.endedAt ?? "")).at(-1);
    const disposition = (): Pick<NodeFact, "state" | "reason"> => {
      return failed === nodeId ? { state: "failed", reason: "failure" }
        : checkpoint !== undefined ? { state: "completed", reason: "checkpoint" }
          : gates.has(nodeId) ? { state: "completed", reason: "gate-result" }
            : observed?.outcome === "skipped" ? { state: "completed", reason: "condition-skipped" }
              : observed !== undefined && observed.outcome !== "done" ? { state: "unfinished", reason: "incomplete-execution" }
                : delegationSettled(repositories, runId, node) ? { state: "completed", reason: "delegation-settled" }
                  : { state: "unfinished", reason: "not-recorded" };
    };
    facts.set(nodeId, { nodeId: node.id, ...disposition() });
  }
  return facts;
}

function leastUnit(runs: readonly ReadonlyMap<string, NodeFact>[], id: string, phase?: "prepare" | "commit"): NodeFact {
  const blank: NodeFact = { nodeId: NodeIdSchema.parse(id), ...(phase === undefined ? {} : { phase }), state: "unfinished", reason: "not-recorded" };
  const facts = runs.map((run) => run.get(unitKey(String(id), phase)) ?? blank);
  return facts.reduce((least, fact) => advance(fact) < advance(least) ? fact : least, facts[0] ?? blank);
}

function leastAdvancedSteps(descriptor: AnyWorkflowDescriptor, runs: readonly ReadonlyMap<string, NodeFact>[]): readonly StepFact[] {
  const kinds = new Map(descriptorRuntimeNodes(descriptor).map((node) => [String(node.id), node.kind]));
  return descriptor.timeline.map((step) => {
    const nodes = step.nodes.flatMap(({ id }) => kinds.get(String(id)) === "transaction"
      ? [leastUnit(runs, String(id), "prepare"), leastUnit(runs, String(id), "commit")] : [leastUnit(runs, String(id))]);
    const state = nodes.some(({ state }) => state === "failed") ? "failed" : nodes.every(({ state }) => state === "completed") ? "completed" : "unfinished";
    return { key: step.key, state, nodes };
  });
}

export function childSteps({ repositories, run, descriptor, older, deps }: ValueSource) {
  const members = repositories.runs.listChildren(run.envelope.runId);
  const retried = new Set(members.map(({ envelope }) => envelope.retryOf));
  const failedMembers = members.filter(({ envelope, lifecycle: settled }) => !retried.has(envelope.runId)
    && settled.state === "terminal" && ["failed", "cancelled", "interrupted"].includes(settled.outcome)).map(({ envelope }) => envelope.runId);
  const children = childWorkflows(descriptor).map((workflow) => {
    const child = workflowDelegatedDescriptor(descriptor, workflow);
    const latest = new Map<string, RunRecord>();
    for (const member of members) {
      if (member.envelope.workflow !== workflow) continue;
      const known = latest.get(member.envelope.itemId);
      if (known === undefined || member.envelope.attempt > known.envelope.attempt) latest.set(member.envelope.itemId, member);
    }
    return { workflow, steps: leastAdvancedSteps(child, older ? [] : [...latest.values()].map((member) => childUnitFacts(repositories, child, member, deps.executions?.(member.envelope.runId) ?? []))) };
  });
  return { children, failedMembers };
}

function failedExecution(observed: Execution | undefined, checkpoint?: RunCheckpointRecord) {
  return observed?.outcome === "failed"
    && (checkpoint === undefined || observed.attempt > checkpoint.attempt
      || (observed.attempt === checkpoint.attempt && (observed.endedAt === undefined || observed.endedAt >= checkpoint.writtenAt)));
}

function incompleteExecution(observed: Execution | undefined, checkpoint?: RunCheckpointRecord) {
  return observed !== undefined && observed.outcome !== "done" && observed.outcome !== "skipped"
    && (checkpoint === undefined || observed.attempt > checkpoint.attempt
      || (observed.attempt === checkpoint.attempt && observed.startedAt !== undefined && observed.startedAt > checkpoint.writtenAt));
}

export function nodeFacts({ nodes, checkpoints, descriptor, run, executions, failure, gates, older, repositories, request }: ValueSource) {
  const facts = new Map<string, NodeFact>();
  for (const node of nodes) {
    const checkpoint = checkpoints.get(node.id);
    const omission = omissionFact(descriptor, run, node, checkpoint);
    const observed = executions.filter(({ nodeId }) => nodeId === node.id).sort((a, b) =>
      a.attempt - b.attempt || (a.startedAt ?? a.endedAt ?? "").localeCompare(b.startedAt ?? b.endedAt ?? "")).at(-1);
    const classify = (): NodeFact => {
      if (omission !== undefined) return omission;
      else if (failure?.nodeId === node.id || failedExecution(observed, checkpoint)) return { nodeId: node.id, state: "failed", reason: "failure" };
      else if (observed?.outcome === "skipped" && checkpoint === undefined) return { nodeId: node.id, state: "completed", reason: "condition-skipped" };
      else if (incompleteExecution(observed, checkpoint)) {
        return { nodeId: node.id, state: "unfinished", reason: "incomplete-execution" };
      } else if (checkpoint !== undefined) return { nodeId: node.id, state: "completed", reason: "checkpoint" };
      else if (gates.some(({ gateId }) => String(gateId) === String(node.id))) return { nodeId: node.id, state: "completed", reason: "gate-result" };
      else if (!older && delegationSettled(repositories, request.runId, node)) return { nodeId: node.id, state: "completed", reason: "delegation-settled" };
      else return uncheckpointedFact(node, run, observed);
    };
    const fact = classify();
    facts.set(node.id, fact);
  }
  return facts;
}

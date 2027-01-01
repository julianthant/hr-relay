import type { DryRunBinding } from "../models/workflow/dry-run.js";
import type { z } from "zod";
import type { AnyCommitTaskContract, AnyPrepareTaskContract, AnyReadTaskContract, AnyTaskContract } from "../models/task/task-contract.js";
import { NodeIdSchema } from "../rules/identity/ids.js";
import type { DelegationEdgeId, ItemId, NodeId, StableRecordId } from "../rules/identity/ids.js";
import type { RetryPolicy } from "../models/sessions/session.js";
import { parseNodeCondition } from "../models/workflow/node-condition.js";
import type { NodeConditionSpec } from "../models/workflow/node-condition.js";
import type { AnyWorkflowRef, ChildRunIdentityContext, BranchNode, DelegationPolicy, GraphNodeBase, ParallelNode } from "../models/workflow/graph.js";
import type { TaskHooks } from "./flow.js";

export interface FlowDecoration {
  readonly nodeId: NodeId;
  readonly contractId: AnyTaskContract["id"];
  readonly hooks: TaskHooks<AnyTaskContract>;
  readonly label: string;
}
export interface FlowInstrumentation {
  readonly hooks: TaskHooks<AnyTaskContract>;
  readonly label: string;
}

type MutableFlowState = {
  readonly input: z.ZodType;
  readonly nodes: GraphNodeBase[];
  readonly decorations: FlowDecoration[];
  readonly instrumentation: FlowInstrumentation[];
};

function nodeId(id: string): NodeId {
  return NodeIdSchema.parse(id);
}

function nodeIds(ids: readonly string[]): readonly NodeId[] {
  return Object.freeze(ids.map(nodeId));
}

function assertUniqueNodeId(state: MutableFlowState, id: NodeId): void {
  if (state.nodes.some((node) => node.id === id)) {
    throw new Error(`workflow graph declares node ${id} more than once`);
  }
}

function assertDeclaredDependencies(state: MutableFlowState, id: NodeId, dependsOn: readonly NodeId[]): void {
  const known = new Set(state.nodes.map((node) => node.id));
  for (const dependency of dependsOn) {
    if (!known.has(dependency)) {
      throw new Error(`workflow node ${id} depends on ${dependency}, which is not a declared upstream node`);
    }
  }
  if (new Set(dependsOn).size !== dependsOn.length) {
    throw new Error(`workflow node ${id} repeats a dependency`);
  }
}

type DownstreamCheck = (owner: string, index: number, target: string) => void;

function checkBranch(node: GraphNodeBase, index: number, targetCases: Map<NodeId, { branchId: NodeId; caseName: string }>, assertDownstream: DownstreamCheck): void {
  const branch = node as unknown as BranchNode<never, Readonly<Record<string, readonly NodeId[]>>>;
  for (const [caseName, targets] of Object.entries(branch.cases)) {
    if (targets.length === 0) throw new Error(`branch ${node.id} case "${caseName}" joins no node`);
    for (const target of targets) {
      const previousCase = targetCases.get(target);
      if (previousCase !== undefined
        && (previousCase.branchId !== node.id || previousCase.caseName !== caseName)) {
        throw new Error(`branch ${node.id} target ${target} appears in more than one case`);
      }
      targetCases.set(target, { branchId: node.id, caseName });
      assertDownstream(`branch ${node.id} case "${caseName}"`, index, String(target));
    }
  }
}

function checkParallel(node: GraphNodeBase, index: number, assertDownstream: DownstreamCheck): void {
  const parallel = node as unknown as ParallelNode;
  for (const branch of parallel.branches) {
    if (branch.nodes.length === 0) {
      throw new Error(`parallel ${node.id} branch "${branch.id}" runs no node`);
    }
    for (const member of branch.nodes) {
      assertDownstream(`parallel ${node.id} branch "${branch.id}"`, index, String(member));
    }
  }
}

function assertControlFlowTargets(nodes: readonly GraphNodeBase[]): void {
  const position = new Map(nodes.map((node, index) => [String(node.id), index]));
  const assertDownstream = (owner: string, index: number, target: string): void => {
    const targetIndex = position.get(target);
    if (targetIndex === undefined) throw new Error(`${owner} targets undeclared node ${target}`);
    if (targetIndex <= index) throw new Error(`${owner} targets ${target}, which is not downstream of it`);
  };
  const targetCases = new Map<NodeId, { branchId: NodeId; caseName: string }>();
  for (const [index, node] of nodes.entries()) {
    if (node.kind === "branch") checkBranch(node, index, targetCases, assertDownstream);
    if (node.kind === "parallel") checkParallel(node, index, assertDownstream);
  }
}

type Push = (node: GraphNodeBase) => unknown;

function step(push: Push, id: string, contract: AnyReadTaskContract, opts: {
  label?: string;
  dependsOn: readonly string[];
  bind: (scope: never) => unknown;
  when?: NodeConditionSpec;
  replay: "checkpoint" | "always-rerun";
  dryRun?: "stop-before-publish";
}): unknown {
  return push({
    kind: "task",
    id: nodeId(id),
    dependsOn: nodeIds(opts.dependsOn),
    ...(opts.label === undefined ? {} : { label: opts.label }),
    uses: contract,
    bind: opts.bind,
    ...(opts.when === undefined ? {} : { when: parseNodeCondition(opts.when) }),
    replay: opts.replay,
    ...(opts.dryRun === undefined ? {} : { dryRun: opts.dryRun }),
  } as GraphNodeBase);
}

function transaction(push: Push, id: string, pair: {
  label?: string;
  dependsOn: readonly string[];
  prepare: { uses: AnyPrepareTaskContract; bind: (scope: never) => unknown };
  commit: { uses: AnyCommitTaskContract; bind: (scope: never) => unknown };
  previewBind?: (scope: never) => DryRunBinding | undefined;
  dryRun: "stop-after-prepare" | "unsupported";
  probePolicy: "always" | "retries-and-recovery-only";
  onAbsence?: "stay-parked";
  probeToFenceMaxMs: number;
  retryBeforeFence?: RetryPolicy;
}): unknown {
  if (!Number.isInteger(pair.probeToFenceMaxMs) || pair.probeToFenceMaxMs <= 0) {
    throw new Error(`transaction ${id} requires a positive integer probeToFenceMaxMs budget`);
  }
  return push({
    kind: "transaction",
    id: nodeId(id),
    dependsOn: nodeIds(pair.dependsOn),
    ...(pair.label === undefined ? {} : { label: pair.label }),
    prepare: Object.freeze({ uses: pair.prepare.uses, bind: pair.prepare.bind }),
    commit: Object.freeze({ uses: pair.commit.uses, bind: pair.commit.bind }),
    leaseScope: "transaction",
    dryRun: pair.dryRun,
    ...(pair.previewBind === undefined ? {} : { previewBind: pair.previewBind }),
    probePolicy: pair.probePolicy,
    ...(pair.onAbsence === undefined ? {} : { onAbsence: pair.onAbsence }),
    probeToFenceMaxMs: pair.probeToFenceMaxMs,
    ...(pair.retryBeforeFence === undefined ? {} : { retryBeforeFence: pair.retryBeforeFence }),
  } as GraphNodeBase);
}

function branch(push: Push, id: string, opts: {
  label?: string;
  dependsOn: readonly string[];
  choose: (scope: never) => string;
  cases: Readonly<Record<string, readonly string[]>>;
}): unknown {
  const cases = Object.entries(opts.cases);
  if (cases.length < 2) throw new Error(`branch ${id} requires at least two cases`);
  return push({
    kind: "branch",
    id: nodeId(id),
    dependsOn: nodeIds(opts.dependsOn),
    ...(opts.label === undefined ? {} : { label: opts.label }),
    choose: opts.choose,
    cases: Object.freeze(Object.fromEntries(
      cases.map(([name, targets]) => [name, nodeIds(targets)]),
    )),
  } as GraphNodeBase);
}

function parallel(
  push: Push,
  id: string,
  branches: readonly { id: string; nodes: readonly string[] }[],
  opts: { join: "all" | "all-settled"; dependsOn?: readonly string[] },
): unknown {
  const branchIds = branches.map((branch) => branch.id);
  if (new Set(branchIds).size !== branchIds.length) {
    throw new Error(`parallel ${id} repeats a branch id`);
  }
  if (branches.length < 2) throw new Error(`parallel ${id} requires at least two branches`);
  return push({
    kind: "parallel",
    id: nodeId(id),
    dependsOn: nodeIds(opts.dependsOn ?? []),
    branches: Object.freeze(branches.map((branch) =>
      Object.freeze({ id: branch.id, nodes: nodeIds(branch.nodes) }))),
    join: opts.join,
  } as GraphNodeBase);
}

function childRun(push: Push, id: string, target: AnyWorkflowRef, opts: {
  label?: string;
  dependsOn: readonly string[];
  sourceRecordIds?: (scope: never) => readonly (readonly StableRecordId[])[];
  edgeId: DelegationEdgeId;
  cardinality: "one" | "many";
  bind: (scope: never) => unknown;
  deriveChildItemId: (input: never, context: ChildRunIdentityContext) => ItemId;
  await: "none" | "terminal";
  join: "one" | "all" | "all-settled" | "none";
  policy: DelegationPolicy;
}): unknown {
  return push({
    kind: "child-run",
    id: nodeId(id),
    dependsOn: nodeIds(opts.dependsOn),
    ...(opts.label === undefined ? {} : { label: opts.label }),
    edgeId: opts.edgeId,
    target,
    cardinality: opts.cardinality,
    bind: opts.bind,
    ...(opts.sourceRecordIds === undefined ? {} : { sourceRecordIds: opts.sourceRecordIds }),
    deriveChildItemId: opts.deriveChildItemId,
    await: opts.await,
    join: opts.join,
    policy: opts.policy,
  } as GraphNodeBase);
}

function gate(push: Push, id: string, decl: {
  dependsOn: readonly string[];
  label: string;
  statusKey?: string;
  resolvedBy: "operator" | "children-terminal" | "external";
  when?: NodeConditionSpec;
  subscribes?: unknown;
  result: z.ZodType;
  resolve?: (event: never) => unknown;
}): unknown {
  if (decl.resolvedBy !== "operator" && decl.subscribes === undefined) {
    throw new Error(`gate ${id} resolved by ${decl.resolvedBy} requires a subscribes source`);
  }
  if (decl.resolvedBy === "operator" && decl.subscribes !== undefined) {
    throw new Error(`gate ${id} resolved by the operator cannot subscribe to a source`);
  }
  return push({
    kind: "gate",
    id: nodeId(id),
    dependsOn: nodeIds(decl.dependsOn),
    label: decl.label,
    ...(decl.statusKey === undefined ? {} : { statusKey: decl.statusKey }),
    resolvedBy: decl.resolvedBy,
    ...(decl.when === undefined ? {} : { when: parseNodeCondition(decl.when) }),
    ...(decl.subscribes === undefined ? {} : { subscribes: decl.subscribes }),
    result: decl.result,
    ...(decl.resolve === undefined ? {} : { resolve: decl.resolve }),
  } as GraphNodeBase);
}

function pushNode(state: MutableFlowState, builder: unknown, node: GraphNodeBase): unknown {
  assertUniqueNodeId(state, node.id);
  assertDeclaredDependencies(state, node.id, node.dependsOn);
  state.nodes.push(Object.freeze(node));
  return builder;
}

type DecorationArgs = [id: string, contractId: AnyTaskContract["id"], hooks: TaskHooks<AnyTaskContract>, label: string];

function decorate(state: MutableFlowState, builder: unknown, [id, contractId, hooks, label]: DecorationArgs): unknown {
  const target = nodeId(id);
  if (!state.nodes.some((node) => node.id === target)) {
    throw new Error(`cannot decorate ${target}: no such node is declared`);
  }
  state.decorations.push(Object.freeze({ nodeId: target, contractId, hooks, label }));
  return builder;
}

function instrument(state: MutableFlowState, builder: unknown, hooks: TaskHooks<AnyTaskContract>, label: string): unknown {
  state.instrumentation.push(Object.freeze({ hooks, label }));
  return builder;
}

function build(state: MutableFlowState, result: { dependsOn: readonly string[] }): unknown {
  assertDeclaredDependencies(state, nodeId("workflow-result"), nodeIds(result.dependsOn));
  if (state.nodes.length === 0) throw new Error("a workflow graph requires at least one node");
  assertControlFlowTargets(state.nodes);
  return Object.freeze({
    input: state.input,
    nodes: Object.freeze([...state.nodes]),
    result,
    decorations: Object.freeze([...state.decorations]),
    instrumentation: Object.freeze([...state.instrumentation]),
  });
}

export function makeBuilder(state: MutableFlowState): unknown {
  const push: Push = node => pushNode(state, builder, node);
  const builder = {
    step: step.bind(undefined, push),
    transaction: transaction.bind(undefined, push),
    branch: branch.bind(undefined, push),
    parallel: parallel.bind(undefined, push),
    childRun: childRun.bind(undefined, push),
    gate: gate.bind(undefined, push),
    decorate: (...args: DecorationArgs): unknown => decorate(state, builder, args),
    instrument: (hooks: TaskHooks<AnyTaskContract>, label: string): unknown => instrument(state, builder, hooks, label),
    build: build.bind(undefined, state),
  };
  return builder;
}

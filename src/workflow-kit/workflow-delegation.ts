import { WORKSHEET_ROW_CHOICE_GATE, WorksheetRowChoiceSchema } from "../models/processing/workbooks/reference-choice.js";
import type { RunRecord } from "../models/run/record.js";
import { deriveSchemaHash } from "../models/validation/schema-bound-value.js";
import type { RuntimeFlowNode } from "../models/workflow/graph.js";
import { NodeIdSchema } from "../rules/identity/ids.js";
import { canonicalJsonStringify } from "../rules/validation/canonical-json.js";
import type { AnyWorkflowDescriptor, WorkflowDryRunSupport } from "./workflow.js";
import { nodeByIdOrThrow } from "./workflow-projections.js";
import type { WorkflowTerminalResultExecution } from "./workflow-terminal.js";

export interface DelegationAccountingPlan {
  readonly joinNodeId: string;
  readonly target: AnyWorkflowDescriptor;
  readonly recompute: readonly string[];
  readonly retain: readonly string[];
}

interface WorkflowDelegationState {
  readonly ownDryRun: WorkflowDryRunSupport;
  support: WorkflowDryRunSupport;
  targets?: ReadonlyMap<string, AnyWorkflowDescriptor>;
}

function upstreamNodeIds(nodes: readonly RuntimeFlowNode[], join: RuntimeFlowNode) {
  const upstream = new Set(join.dependsOn);
  for (const node of nodes.toReversed()) {
    if (upstream.has(node.id)) for (const dependency of node.dependsOn) upstream.add(dependency);
  }
  return upstream;
}

type DescriptorState = Readonly<{
  projectionStateOf: (descriptor: object) => WorkflowDelegationState;
  descriptorRuntimeNodes: (descriptor: AnyWorkflowDescriptor) => readonly RuntimeFlowNode[];
  workflowDryRunSupport: (descriptor: AnyWorkflowDescriptor) => WorkflowDryRunSupport;
  workflowTerminalResultExecution: (descriptor: object) => WorkflowTerminalResultExecution;
}>;

type Bindings = ReadonlyMap<AnyWorkflowDescriptor, ReadonlyMap<string, AnyWorkflowDescriptor>>;

function resolveBindings(descriptors: readonly AnyWorkflowDescriptor[], context: DescriptorState) {
  const { projectionStateOf, descriptorRuntimeNodes, workflowTerminalResultExecution } = context;
  const all = new Map(descriptors.map(descriptor => [String(descriptor.id), descriptor]));
  if (all.size !== descriptors.length) throw new Error("workflow delegation registry has duplicate identifiers");
  return new Map(descriptors.map(descriptor => {
    projectionStateOf(descriptor);
    const targets = new Map<string, AnyWorkflowDescriptor>();
    for (const node of descriptorRuntimeNodes(descriptor)) {
      if (node.kind !== "child-run") continue;
      const target = all.get(node.target.id);
      if (target === undefined) throw new Error(`workflow delegation target ${node.target.id} is not registered`);
      projectionStateOf(target);
      if (deriveSchemaHash(target.input, "input") !== deriveSchemaHash(node.target.input, "input")
        || workflowTerminalResultExecution(target).schemaHash !== deriveSchemaHash(node.target.result, "output")) throw new Error("delegation-target-contract-mismatch");
      targets.set(String(node.id), target);
    }
    checkChildStartRows(descriptor, targets, descriptorRuntimeNodes);
    return [descriptor, targets] as const;
  }));
}

function childSupport(support: WorkflowDryRunSupport, child: WorkflowDryRunSupport, target: AnyWorkflowDescriptor, nodeId: string): WorkflowDryRunSupport {
  if (child.state === "unsupported" && child.reason !== "no-transaction-node") {
    return child.reason === "descendant-declares-unsupported" ? child
      : Object.freeze({ state: "unsupported", reason: "descendant-declares-unsupported", workflowId: target.id, nodeId: child.nodeId });
  } else if (child.state === "supported" && support.state === "unsupported" && support.reason === "no-transaction-node") {
    return Object.freeze({ state: "supported", firstDelegationNodeId: nodeId });
  }
  return support;
}

type Qualification = Readonly<{ support: WorkflowDryRunSupport; depth: number }>;
type SupportTraversal = {
  bindings: Bindings;
  projectionStateOf: DescriptorState["projectionStateOf"];
  qualified: Map<AnyWorkflowDescriptor, Qualification>;
  visiting: Set<AnyWorkflowDescriptor>;
};

function visitSupport(traversal: SupportTraversal, descriptor: AnyWorkflowDescriptor): Qualification {
  const { bindings, projectionStateOf, qualified, visiting } = traversal;
  if (visiting.has(descriptor)) throw new Error(`workflow delegation cycle at ${descriptor.id}`);
  const retained = qualified.get(descriptor);
  if (retained !== undefined) return retained;
  visiting.add(descriptor);
  const own = projectionStateOf(descriptor).ownDryRun;
  let support: WorkflowDryRunSupport = own, depth = 1;
  const targets = bindings.get(descriptor);
  if (targets === undefined) throw new Error("delegation-target-registration-unavailable");
  for (const [nodeId, target] of targets) {
    const { support: child, depth: childDepth } = visitSupport(traversal, target);
    depth = Math.max(depth, 1 + childDepth);
    support = childSupport(support, child, target, nodeId);
  }
  if (depth > 16) throw new Error(`workflow delegation depth exceeds 16 at ${descriptor.id}`);
  if (own.state === "unsupported" && own.reason === "node-declares-unsupported") support = own;
  visiting.delete(descriptor);
  const result = Object.freeze({ support, depth });
  qualified.set(descriptor, result);
  return result;
}

function bindWorkflowDelegationTargets(context: DescriptorState, descriptors: readonly AnyWorkflowDescriptor[]): void {
  const { projectionStateOf } = context;
  const bindings = resolveBindings(descriptors, context);
  const traversal: SupportTraversal = { bindings, projectionStateOf, qualified: new Map(), visiting: new Set() };
  for (const descriptor of descriptors) {
    visitSupport(traversal, descriptor);
    const existing = projectionStateOf(descriptor).targets, targets = bindings.get(descriptor);
    if (targets === undefined || existing !== undefined && (existing.size !== targets.size
      || [...existing].some(([id, target]) => targets.get(id) !== target))) throw new Error("delegation-target-registration-changed");
  }
  for (const [descriptor, targets] of bindings) {
    const state = projectionStateOf(descriptor);
    state.targets = targets; state.support = visitSupport(traversal, descriptor).support;
  }
}

type StartRow = AnyWorkflowDescriptor["startRows"][number];
type ChildRows = {
  id: string;
  childOf: (workflow: string) => AnyWorkflowDescriptor;
  descriptorRuntimeNodes: DescriptorState["descriptorRuntimeNodes"];
  covered: Map<string, string>;
  targeted: Set<string>;
  named: Set<string>;
};

function recordCoverage(rows: ChildRows, row: StartRow, unit: string): void {
  const other = rows.covered.get(unit);
  if (other !== undefined) throw new Error(`${rows.id}: start rows "${other}" and "${row.key}" both show ${unit}`);
  rows.covered.set(unit, row.key);
}

function coverRow(row: StartRow, rows: ChildRows): void {
  const { id, childOf, descriptorRuntimeNodes, named } = rows;
  for (const member of row.members) {
    if (member.workflow === undefined) continue;
    const child = childOf(member.workflow);
    named.add(member.workflow);
    const step = child.timeline.find(({ key }) => key === member.step);
    if (step === undefined) throw new Error(`${id}: start row "${row.key}" names step "${member.step}", which is not on the timeline of child workflow "${member.workflow}"`);
    const childNodes = descriptorRuntimeNodes(child);
    for (const nodeId of member.nodes ?? step.nodes.map((node) => String(node.id))) {
      if (!step.nodes.some((node) => String(node.id) === nodeId)) throw new Error(`${id}: start row "${row.key}" names node "${nodeId}", which is not in step "${member.step}" of child workflow "${member.workflow}"`);
      const node = nodeByIdOrThrow(String(child.id), childNodes, NodeIdSchema.parse(nodeId), `start row "${row.key}"`);
      if (member.phase !== undefined && node.kind !== "transaction") throw new Error(`${id}: start row "${row.key}" names the ${member.phase} phase of ${node.kind} node "${nodeId}" of child workflow "${member.workflow}"`);
      const phases = node.kind === "transaction" ? member.phase === undefined ? ["prepare", "commit"] : [member.phase] : [undefined];
      for (const phase of phases) {
        const unit = `${phase === undefined ? "" : `the ${phase} phase of `}node "${nodeId}" of child workflow "${member.workflow}"`;
        recordCoverage(rows, row, unit);
      }
    }
  }
}

function requireChildCoverage(workflow: string, rows: ChildRows): void {
  const { id, childOf, descriptorRuntimeNodes, covered, targeted } = rows;
  const child = childOf(workflow);
  const childNodes = descriptorRuntimeNodes(child);
  for (const step of child.timeline) {
    for (const { id: nodeId } of step.nodes) {
      const node = nodeByIdOrThrow(String(child.id), childNodes, NodeIdSchema.parse(String(nodeId)), "start rows");
      const units = node.kind === "transaction" ? ["the prepare phase of ", "the commit phase of "] : [""];
      const missing = units.find(unit => !covered.has(`${unit}node "${nodeId}" of child workflow "${workflow}"`));
      if (missing !== undefined) {
        throw new Error(`${id}: no start row shows ${missing}node "${nodeId}" of step "${step.key}" of child workflow "${workflow}"`);
      }
    }
  }
  for (const { step, ownStartOnly } of child.stepOmissions) {
    if (ownStartOnly === true) continue;
    if (!targeted.has(`${workflow}/${step}`)) throw new Error(`${id}: step "${step}" of child workflow "${workflow}" takes typed values, but no start row targets it`);
  }
}

function checkChildStartRows(descriptor: AnyWorkflowDescriptor, targets: ReadonlyMap<string, AnyWorkflowDescriptor>, descriptorRuntimeNodes: DescriptorState["descriptorRuntimeNodes"]): void {
  const id = String(descriptor.id);
  const children = new Map([...targets.values()].map((target) => [String(target.id), target]));
  const covered = new Map<string, string>();
  const targeted = new Set<string>();
  const named = new Set<string>();
  const childOf = (workflow: string): AnyWorkflowDescriptor => {
    const child = children.get(workflow);
    if (child === undefined) throw new Error(`${id}: start rows name child workflow "${workflow}", which is not bound`);
    return child;
  };
  const rows = { id, childOf, descriptorRuntimeNodes, covered, targeted, named };
  for (const row of descriptor.startRows) {
    coverRow(row, rows);
    if (row.target?.workflow === undefined) continue;
    const child = childOf(row.target.workflow);
    const manual = child.stepOmissions.find(({ step }) => step === row.target?.step);
    if (manual === undefined || manual.ownStartOnly === true) {
      throw new Error(`${id}: start row "${row.key}" targets step "${row.target.step}" of child workflow "${row.target.workflow}", which declares no manual entry`);
    }
    targeted.add(`${row.target.workflow}/${row.target.step}`);
  }
  for (const workflow of named) requireChildCoverage(workflow, rows);
}

function delegationAccountingPlan(context: DescriptorState, descriptor: AnyWorkflowDescriptor): DelegationAccountingPlan | undefined {
  const { projectionStateOf, descriptorRuntimeNodes, workflowDryRunSupport, workflowTerminalResultExecution } = context;
  const nodes = descriptorRuntimeNodes(descriptor), state = projectionStateOf(descriptor);
  const worksheetChoice = nodes.find(node => node.kind === "gate" && node.id === WORKSHEET_ROW_CHOICE_GATE
    && node.resolvedBy === "operator" && node.when?.of.from === "input" && node.result === WorksheetRowChoiceSchema);
  if ((descriptor.artifactProjections?.length ?? 0) > 0
    || nodes.some(node => node !== worksheetChoice && node.kind !== "child-run" && (node.kind !== "task" || node.uses.effect !== "read"))) return;
  const joins = nodes.flatMap(node => {
    if (node.kind !== "child-run" || node.await !== "terminal" || node.join !== "all-settled"
      || node.policy.afterChildRetry !== "manual-parent-resume") return [];
    const target = state.targets?.get(String(node.id));
    return target !== undefined && workflowDryRunSupport(target).state === "supported" ? [{ node, target }] : [];
  });
  const join = joins.length === 1 ? joins[0] : undefined;
  if (join === undefined || worksheetChoice !== undefined && !upstreamNodeIds(nodes, join.node).has(worksheetChoice.id)) return;
  const affected = new Set<string>([join.node.id]);
  for (const node of nodes) if (node.dependsOn.some(id => affected.has(id))) affected.add(node.id);
  const accounting = nodes.filter(node => affected.has(node.id) && node.id !== join.node.id);
  if (accounting.length === 0 || accounting.some(node => node.kind !== "task" || node.uses.effect !== "read"
    || node.uses.provenance.default !== "derived")
    || workflowTerminalResultExecution(descriptor).dependsOn.some(id => !affected.has(id))) return;
  return Object.freeze({ joinNodeId: join.node.id, target: join.target, recompute: Object.freeze(accounting.map(node => String(node.id))),
    retain: Object.freeze(nodes.filter(node => !affected.has(node.id)).map(node => String(node.id))) });
}

type DelegationContext = DescriptorState & {
  authorizations: WeakMap<object, Readonly<{ descriptor: AnyWorkflowDescriptor; run: string; accounting?: DelegationAccountingPlan }>>;
};

function workflowDelegatedDescriptor(
  { projectionStateOf }: DescriptorState, descriptor: AnyWorkflowDescriptor, workflow: string,
): AnyWorkflowDescriptor {
  const targets = projectionStateOf(descriptor).targets;
  if (targets === undefined) throw new Error(`${descriptor.id} delegation targets are not bound`);
  const found = [...targets.values()].find((target) => String(target.id) === workflow);
  if (found === undefined) throw new Error(`${descriptor.id} does not delegate to ${workflow}`);
  return found;
}

function authorizeWorkflowDelegationRefresh(
  context: DelegationContext, descriptor: AnyWorkflowDescriptor, run: RunRecord,
): object | undefined {
  const { projectionStateOf, descriptorRuntimeNodes, workflowDryRunSupport, authorizations } = context;
  const state = projectionStateOf(descriptor);
  if (descriptor.id !== run.envelope.workflow || descriptor.version !== run.envelope.descriptorVersion
    || descriptor.contractFingerprint !== run.envelope.contractFingerprint) throw new Error("delegation-refresh-definition-mismatch");
  if (descriptorRuntimeNodes(descriptor).some(node => node.kind === "child-run") && state.targets === undefined) throw new Error("delegation-refresh-target-authority-unavailable");
  const support = workflowDryRunSupport(descriptor);
  const accounting = delegationAccountingPlan(context, descriptor);
  if ((support.state !== "unsupported" || support.reason !== "no-transaction-node") && accounting === undefined) return undefined;
  const authorization = Object.freeze({});
  authorizations.set(authorization, { descriptor, run: canonicalJsonStringify(run), ...(accounting === undefined ? {} : { accounting }) });
  return authorization;
}

function assertWorkflowDelegationRefreshAuthorization(
  { authorizations, workflowDryRunSupport }: DelegationContext, authorization: object | undefined, run: RunRecord,
): AnyWorkflowDescriptor {
  const bound = authorization === undefined ? undefined : authorizations.get(authorization);
  if (bound === undefined || bound.run !== canonicalJsonStringify(run)) throw new Error("delegation-refresh-factory-authorization-unavailable");
  const support = workflowDryRunSupport(bound.descriptor);
  if ((support.state !== "unsupported" || support.reason !== "no-transaction-node") && bound.accounting === undefined) throw new Error("delegation-refresh-transactions-unsupported");
  return bound.descriptor;
}

function workflowDelegationAccounting(
  context: DelegationContext, authorization: object, run: RunRecord,
): DelegationAccountingPlan | undefined {
  assertWorkflowDelegationRefreshAuthorization(context, authorization, run);
  return context.authorizations.get(authorization)?.accounting;
}

export function createWorkflowDelegation(descriptorState: DescriptorState) {
  const { projectionStateOf, descriptorRuntimeNodes, workflowDryRunSupport, workflowTerminalResultExecution } = descriptorState;
  const context: DelegationContext = {
    projectionStateOf, descriptorRuntimeNodes, workflowDryRunSupport, workflowTerminalResultExecution,
    authorizations: new WeakMap(),
  };
  return {
    bindWorkflowDelegationTargets: bindWorkflowDelegationTargets.bind(undefined, context),
    workflowDelegatedDescriptor: workflowDelegatedDescriptor.bind(undefined, context),
    authorizeWorkflowDelegationRefresh: authorizeWorkflowDelegationRefresh.bind(undefined, context),
    assertWorkflowDelegationRefreshAuthorization: assertWorkflowDelegationRefreshAuthorization.bind(undefined, context),
    workflowDelegationAccounting: workflowDelegationAccounting.bind(undefined, context),
  };
}

import type { RuntimeFlowNode } from "../models/workflow/graph.js";
import { StartRowDeclarationSchema, type StartRowDeclaration } from "../models/workflow/step-omission.js";
import { NodeIdSchema } from "../rules/identity/ids.js";
import { deepFreeze } from "../rules/validation/immutability.js";
import { nodeByIdOrThrow } from "./workflow-projections.js";

interface StartRows {
  id: string;
  nodes: readonly RuntimeFlowNode[];
  timeline: readonly Readonly<{ key: string; label: string; nodes: readonly Readonly<{ id: string }>[] }>[];
  switchable: ReadonlySet<string>;
  declared: readonly StartRowDeclaration[] | undefined;
  stopping: ReadonlySet<string>;
}

export function deriveStartRows(input: StartRows): readonly StartRowDeclaration[] {
  const { id, timeline, switchable, declared } = input;
  if (declared === undefined) {
    return Object.freeze(timeline.map((step): StartRowDeclaration => deepFreeze({
      key: step.key, label: step.label, members: [{ step: step.key }],
      ...(switchable.has(step.key) ? { target: { step: step.key } } : {}),
    })));
  }
  const rows = declared.map((row) => StartRowDeclarationSchema.parse(row));
  const context = rowContext(input);
  const keys = new Set<string>();
  const labels = new Set<string>();
  for (const row of rows) {
    if (keys.has(row.key)) throw new Error(`${id}: start row key "${row.key}" is declared twice`);
    if (labels.has(row.label)) throw new Error(`${id}: start row label "${row.label}" is declared twice`);
    keys.add(row.key);
    labels.add(row.label);
    coverMembers(context, row);
    if (row.target !== undefined) assertTarget(context, row, row.target);
  }
  assertCoverage(context);
  return Object.freeze(rows.map((row) => deepFreeze(row)));
}

type RowContext = ReturnType<typeof rowContext>;

function rowContext(input: StartRows) {
  const { id, timeline, nodes } = input;
  const stepByKey = new Map(timeline.map((step) => [step.key, step]));
  const covered = new Map<string, string>();
  const targeted = new Map<string, string>();
  const cover = (row: string, unit: string): void => {
    const other = covered.get(unit);
    if (other !== undefined) throw new Error(`${id}: start rows "${other}" and "${row}" both show ${unit}`);
    covered.set(unit, row);
  };
  const delegated = new Set(nodes.flatMap((node) => node.kind === "child-run" ? [String(node.target.id)] : []));
  const delegatedOrThrow = (row: string, workflow: string, role: "names" | "targets"): void => {
    if (!delegated.has(workflow)) throw new Error(`${id}: start row "${row}" ${role} child workflow "${workflow}", which this workflow does not delegate to`);
  };
  return { ...input, stepByKey, covered, targeted, cover, delegatedOrThrow };
}

function coverMembers(context: RowContext, row: StartRowDeclaration): void {
  const { id, nodes, stepByKey, cover, delegatedOrThrow } = context;
  for (const member of row.members) {
    if (member.workflow !== undefined) {
      delegatedOrThrow(row.key, member.workflow, "names");
      continue;
    }
    const step = stepByKey.get(member.step);
    if (step === undefined) throw new Error(`${id}: start row "${row.key}" names step "${member.step}", which is not on the timeline`);
    const memberNodes = member.nodes ?? step.nodes.map((node) => node.id);
    for (const nodeId of memberNodes) {
      if (!step.nodes.some((node) => node.id === nodeId)) throw new Error(`${id}: start row "${row.key}" names node "${nodeId}", which is not in step "${member.step}"`);
      const node = nodeByIdOrThrow(id, nodes, NodeIdSchema.parse(nodeId), `start row "${row.key}"`);
      if (member.phase !== undefined && node.kind !== "transaction") throw new Error(`${id}: start row "${row.key}" names the ${member.phase} phase of ${node.kind} node "${nodeId}"`);
      const phases = node.kind === "transaction" ? member.phase === undefined ? ["prepare", "commit"] : [member.phase] : [undefined];
      for (const phase of phases) cover(row.key, phase === undefined ? `node "${nodeId}"` : `the ${phase} phase of node "${nodeId}"`);
    }
  }
}

function assertTarget(context: RowContext, row: StartRowDeclaration, targetStep: NonNullable<StartRowDeclaration["target"]>): void {
  const { id, nodes, stepByKey, stopping, switchable, targeted, delegatedOrThrow } = context;
  const { workflow, step: target } = targetStep;
  if (workflow !== undefined) delegatedOrThrow(row.key, workflow, "targets");
  const linkedStop = workflow === undefined && stopping.has(target);
  const ownMember = row.members.some(member => member.workflow === workflow && member.step === target
    && (linkedStop || member.nodes === undefined) && member.phase === undefined);
  const childMember = linkedStop && nodes.some(node => node.kind === "child-run"
    && stepByKey.get(target)?.nodes.some(member => member.id === node.id)
    && row.members.some(member => member.workflow === node.target.id));
  if (!ownMember && !childMember) {
    throw new Error(`${id}: start row "${row.key}" targets step "${target}", which is not one of its whole-step members`);
  }
  if (workflow === undefined && !switchable.has(target)) throw new Error(`${id}: start row "${row.key}" targets step "${target}", which declares neither a selection nor manual entry`);
  const unit = workflow === undefined ? `step "${target}"` : `step "${target}" of child workflow "${workflow}"`;
  const other = targeted.get(unit);
  if (other !== undefined && !linkedStop) throw new Error(`${id}: start rows "${other}" and "${row.key}" both target ${unit}`);
  targeted.set(unit, row.key);
}

function assertCoverage({ timeline, nodes, id, covered, switchable, targeted }: RowContext): void {
  for (const step of timeline) {
    for (const { id: nodeId } of step.nodes) {
      const node = nodeByIdOrThrow(id, nodes, NodeIdSchema.parse(nodeId), "start rows");
      const units = node.kind === "transaction" ? [`the prepare phase of node "${nodeId}"`, `the commit phase of node "${nodeId}"`] : [`node "${nodeId}"`];
      const missing = units.find(unit => !covered.has(unit));
      if (missing !== undefined) throw new Error(`${id}: no start row shows ${missing} of step "${step.key}"`);
    }
    if (switchable.has(step.key) && !targeted.has(`step "${step.key}"`)) throw new Error(`${id}: step "${step.key}" can be switched off, but no start row targets it`);
  }
}

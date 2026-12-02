import { z } from "zod";
import { assertSchemaOffersCollectionPath } from "../models/validation/contract-boundary.js";
import type { EvidenceSchemaReader } from "../models/storage/evidence-schema-admission.js";
import type { AnyTaskContract } from "../models/task/task-contract.js";
import type { RunCheckpointRecord } from "../models/workflow/checkpoint.js";
import {
  GraphNodeKindSchema,
  DelegationManifestRefSchema,
  childRunOutcomeSchema,
  projectTransactionOutcome,
  type GraphNodeBase,
  type RuntimeFlowNode,
} from "../models/workflow/graph.js";
import {
  GateProjectionDefinitionSchema,
  NodePurposeSpecSchema,
  StepProjectionSchema,
  TimelineCategoryProjectionSchema,
  TimelineCategorySpecSchema,
  type GateProjectionDefinition,
  type NodePurposeSpec,
  type StepProjection,
  type TimelineCategoryProjection,
  type WorkflowOperatorField,
} from "../models/workflow/presentation.js";
import { schemaAcceptsUnchanged, valueLeafSchemaForManual, valueLeafSchemas } from "../models/workflow/rerun-values.js";
import {
  StartRowDeclarationSchema,
  StepOmissionFormSchema,
  stepManualFieldFitsLeaf,
  stepManualFiniteFacts,
  type StartRowDeclaration,
  type StepManualDeclaration,
  type StepOmissionSpec,
} from "../models/workflow/step-omission.js";
import { BrowserSystemIdSchema, NodeIdSchema } from "../rules/identity/ids.js";
import { deepFreeze } from "../rules/validation/immutability.js";
import { TransactionOutcomeSchema } from "../rules/write-safety/write-safety-primitives.js";

// Widening happens once; `kind` is re-parsed first.
export function runtimeNodes(nodes: readonly GraphNodeBase[]): readonly RuntimeFlowNode[] {
  for (const node of nodes) {
    GraphNodeKindSchema.parse(node.kind);
    NodeIdSchema.parse(node.id);
  }
  return nodes as readonly RuntimeFlowNode[];
}

export function contractsOf(node: RuntimeFlowNode): readonly AnyTaskContract[] {
  switch (node.kind) {
    case "task": return [node.uses];
    case "transaction": return [node.prepare.uses, node.commit.uses];
    default: return [];
  }
}

/** "Which schema owns this node's output FIELD PATHS" — for a transaction, the COMMIT contract's output (e.g. `savedState.timekeeperName`), not the wrapper or the checkpoint schema. */
export function outputSchemaOf(node: RuntimeFlowNode): z.ZodType | undefined {
  switch (node.kind) {
    case "task": return node.uses.output;
    case "transaction": return node.commit.uses.output;
    case "gate": return node.result;
    default: return undefined;
  }
}

// Transactions checkpoint the whole outcome, then project the derive value.
type TerminalEvidenceBinding = Readonly<{
  /** The schema the durable checkpoint row is bound to. */
  checkpointSchema: z.ZodType;
  /** Durable value → the scope value handed to `derive`. Fails loud on drift. */
  project: (storedValue: unknown, context: string, retained?: Readonly<{ checkpoint: RunCheckpointRecord; schemaReader?: EvidenceSchemaReader }>) => unknown;
}>;

export function terminalEvidenceOf(node: RuntimeFlowNode): TerminalEvidenceBinding | undefined {
  switch (node.kind) {
    case "task":
      return { checkpointSchema: node.uses.output, project: (value) => node.uses.output.parse(value) };
    case "child-run":
      { const schema = node.await === "none" ? DelegationManifestRefSchema : node.cardinality === "one" ? childRunOutcomeSchema(node.target.result) : z.array(childRunOutcomeSchema(node.target.result));
        return { checkpointSchema: schema, project: value => schema.parse(value) }; }
    case "gate":
      return { checkpointSchema: node.result, project: (value) => node.result.parse(value) };
    case "transaction": {
      const commit = node.commit.uses;
      return {
        checkpointSchema: TransactionOutcomeSchema,
        project: (value, context, retained) => projectTransactionOutcome(commit, value, context, retained),
      };
    }
    default: return undefined;
  }
}

// One label rule shared by every surface.
export function runtimeNodeLabel(node: RuntimeFlowNode): string {
  switch (node.kind) {
    case "task": return node.label ?? node.uses.title;
    case "transaction": return node.label ?? node.commit.uses.title;
    case "gate": return node.label;
    default: return node.id;
  }
}

export function deriveSteps(nodes: readonly RuntimeFlowNode[]): readonly StepProjection[] {
  const steps: StepProjection[] = [];
  for (const node of nodes) {
    if (node.kind === "transaction") {
      const base = node.label ?? node.commit.uses.title;
      steps.push(StepProjectionSchema.parse({
        key: `${node.id}/prepare`, nodeId: node.id, label: `${base} — prepare`,
        kind: "prepare", taskId: node.prepare.uses.id, conditional: false,
      }));
      steps.push(StepProjectionSchema.parse({
        key: `${node.id}/commit`, nodeId: node.id, label: `${base} — commit`,
        kind: "commit", taskId: node.commit.uses.id, conditional: false,
      }));
      continue;
    }
    steps.push(StepProjectionSchema.parse({
      key: node.id,
      nodeId: node.id,
      label: runtimeNodeLabel(node),
      kind: node.kind,
      ...(node.kind === "task" ? { taskId: node.uses.id } : {}),
      conditional: (node.kind === "task" || (node.kind === "gate" && node.resolvedBy === "operator")) && node.when !== undefined,
    }));
  }
  return Object.freeze(steps);
}

// The Start run projection's inferred switch: every member a task under one boolean condition on a top-level input field.
function selectedByOneInputCondition(id: string, nodes: readonly RuntimeFlowNode[], members: readonly string[], owner: string): boolean {
  const memberNodes = members.map((member) => nodeByIdOrThrow(id, nodes, NodeIdSchema.parse(member), owner));
  const condition = memberNodes[0]?.kind === "task" ? memberNodes[0].when : undefined;
  return condition !== undefined
    && (condition.kind === "is-true" || condition.kind === "is-false")
    && condition.of.from === "input"
    && !String(condition.of.path).includes(".")
    && memberNodes.every((node) => node.kind === "task" && JSON.stringify(node.when) === JSON.stringify(condition));
}

// Manual producers cannot mint gate or transaction authority, typed values stand for exactly the leaves they replace,
// and a step whose gate, publishing task or transaction keeps running cannot also be switched off.
export function deriveStepOmissions(
  id: string,
  nodes: readonly RuntimeFlowNode[],
  declared: readonly Readonly<{ key: string; nodes: readonly string[]; selection?: Readonly<{ inputField: string; selectedWhen: boolean }>; manual?: StepManualDeclaration }>[] | undefined,
): readonly StepOmissionSpec[] {
  const specs: StepOmissionSpec[] = [];
  const declaredSteps = new Map(declared?.map((category) => [category.key, category.manual]));
  for (const category of declared ?? []) {
    const manual = category.manual;
    if (manual === undefined) continue;
    const owner = `step "${category.key}" omission`;
    const form = StepOmissionFormSchema.parse(manual.form);
    const members = new Set(category.nodes);
    for (const produced of Object.keys(manual.produces)) {
      if (!members.has(produced)) {
        throw new Error(`${id}: ${owner} produces node "${produced}", which is not a member of that step`);
      }
      const node = nodeByIdOrThrow(id, nodes, NodeIdSchema.parse(produced), owner);
      if (node.kind !== "task") {
        throw new Error(`${id}: ${owner} produces ${node.kind} node "${produced}"; only task nodes are ever asserted`);
      }
      if (node.dryRun === "stop-before-publish") {
        throw new Error(`${id}: ${owner} produces publishing task "${produced}"; a publishing task always runs`);
      }
      if (typeof manual.produces[produced] !== "function") {
        throw new Error(`${id}: ${owner} producer for "${produced}" is not a function`);
      }
    }
    const skips = manual.skips ?? [];
    if (manual.stop !== undefined
      && (manual.off !== "values" || manual.stop.trim() === "" || form.fields.length !== 0 || Object.keys(manual.produces).length !== 0 || skips.length === 0)) {
      throw new Error(`${id}: ${owner} can only stop with no typed values and at least one skipped node`);
    }
    if (manual.stop === undefined && manual.off !== undefined && (manual.off === "manual") !== (form.fields.length === 0)) {
      throw new Error(`${id}: ${owner} requires fields exactly when off takes values`);
    }
    if (new Set(skips).size !== skips.length) throw new Error(`${id}: ${owner} skips a node twice`);
    for (const skipped of skips) {
      if (!members.has(skipped)) throw new Error(`${id}: ${owner} skips node "${skipped}", which is not a member of that step`);
      if (Object.hasOwn(manual.produces, skipped)) throw new Error(`${id}: ${owner} both produces and skips node "${skipped}"`);
      const node = nodeByIdOrThrow(id, nodes, NodeIdSchema.parse(skipped), owner);
      const routing = manual.off !== undefined && (node.kind === "child-run" || node.kind === "branch");
      if (!routing && node.kind !== "task" && node.kind !== "gate" && node.kind !== "transaction") {
        throw new Error(`${id}: ${owner} skips ${node.kind} node "${skipped}"; only a task, gate or transaction is ever skipped`);
      }
      if ((node.kind === "gate" || node.kind === "transaction") && manual.skipsGatesAndTransactions !== true) {
        throw new Error(`${id}: ${owner} skips ${node.kind} node "${skipped}"; a gate or transaction always runs`);
      }
      if (node.kind === "task" && node.dryRun === "stop-before-publish" && manual.off !== "manual") {
        throw new Error(`${id}: ${owner} skips publishing task "${skipped}"; a publishing task always runs`);
      }
      if (node.kind === "branch") {
        for (const target of Object.values(node.cases).flat()) {
          if (skips.some(member => member === target)) continue;
          const dependent = nodeByIdOrThrow(id, nodes, target, owner);
          if (manual.orderOnlyReaders?.includes(target) !== true && dependent.dependsOn.some(id => skips.includes(id))) continue;
          throw new Error(`${id}: ${owner} skips branch "${skipped}" but "${target}" would still run`);
        }
      }
    }
    const skipped = new Set(skips);
    const kept = new Set(manual.keeps);
    for (const member of kept) {
      const node = nodeByIdOrThrow(id, nodes, NodeIdSchema.parse(member), owner);
      const operatorGate = node.kind === "gate" && node.resolvedBy === "operator" && (node.dependsOn.length === 0
        || node.when?.of.from === "node" && node.dependsOn.length === 1 && Object.hasOwn(manual.produces, node.when.of.nodeId));
      const ingressRead = node.kind === "task" && node.dependsOn.length === 0 && node.replay === "always-rerun"
        && node.uses.subject.kind === "none" && (node.uses.providers?.length ?? 0) > 0 && node.uses.artifacts === undefined
        && !isPreviewBoundary(node) && nodes.some(candidate => Object.hasOwn(manual.produces, candidate.id) && candidate.dependsOn.includes(node.id));
      const validation = node.kind === "task" && node.uses.id.startsWith("workflow:") && node.uses.provenance.default === "derived"
        && node.uses.subject.kind === "none" && node.uses.artifacts === undefined && !isPreviewBoundary(node)
        && node.dependsOn.some(dependency => Object.hasOwn(manual.produces, dependency));
      const inputBacked = manual.bindInput !== undefined && (node.kind === "child-run"
        || node.kind === "task" && !isPreviewBoundary(node) && !node.uses.providers?.length
          && node.uses.subject.kind === "none");
      if (manual.off !== "values" || !members.has(member) || skipped.has(member) || Object.hasOwn(manual.produces, member)
        || !operatorGate && !ingressRead && !validation && !inputBacked) {
        throw new Error(`${id}: ${owner} can only keep an ingress read, operator gate, local validation, or input-backed reader`);
      }
    }
    const switchable = category.selection !== undefined || selectedByOneInputCondition(id, nodes, category.nodes, owner);
    for (const member of category.nodes) {
      if (skipped.has(member) || Object.hasOwn(manual.produces, member)) continue;
      const node = nodeByIdOrThrow(id, nodes, NodeIdSchema.parse(member), owner);
      if (manual.off !== undefined && !kept.has(member)) throw new Error(`${id}: ${owner} leaves "${member}" running when off`);
      const read = node.dependsOn.find((dependency) => skipped.has(String(dependency)));
      if (read !== undefined) throw new Error(`${id}: ${owner} runs node "${member}", which reads skipped node "${String(read)}"`);
      if (switchable && (isPreviewBoundary(node) || node.kind === "gate")) {
        throw new Error(`${id}: ${owner} keeps ${node.kind} node "${member}" running, so the step cannot also be switched off`);
      }
    }
    for (const reader of manual.orderOnlyReaders ?? []) {
      const node = nodeByIdOrThrow(id, nodes, NodeIdSchema.parse(reader), owner);
      if (members.has(reader) || !node.dependsOn.some((dependency) => skipped.has(String(dependency)))) {
        throw new Error(`${id}: ${owner} names order-only reader "${reader}", which is not a node of another step that waits on a skipped member`);
      }
    }
    for (const dependent of manual.alsoSkips ?? []) {
      if (dependent === category.key || declaredSteps.get(dependent) === undefined) {
        throw new Error(`${id}: ${owner} also skips "${dependent}", which must be another omittable step`);
      }
    }
    for (const field of form.fields) {
      if (field.replaces === undefined) continue;
      const fieldOwner = `${id}: ${owner} field "${field.key}"`;
      if (!Object.hasOwn(manual.produces, field.replaces.nodeId)) {
        throw new Error(`${fieldOwner} replaces a value of node "${field.replaces.nodeId}", which the declaration does not produce`);
      }
      const node = nodeByIdOrThrow(id, nodes, NodeIdSchema.parse(field.replaces.nodeId), owner);
      if (node.kind !== "task") throw new Error(`${fieldOwner} replaces a value of ${node.kind} node "${field.replaces.nodeId}"`);
      const leaves = valueLeafSchemas(node.uses.output, field.replaces.path.split("."));
      if (leaves.length === 0) throw new Error(`${fieldOwner} replaces "${field.replaces.path}", which node "${field.replaces.nodeId}"'s output does not offer`);
      const target = `"${field.replaces.nodeId}.${field.replaces.path}"`;
      const leaf = valueLeafSchemaForManual(node.uses.output, field.replaces.path.split("."));
      if (leaf === undefined) throw new Error(`${fieldOwner} replaces ${target}, which a union, check or transform above it keeps from being proven`);
      const finite = stepManualFiniteFacts(field);
      const refused = finite?.find((fact) => !schemaAcceptsUnchanged(leaf, fact));
      if (refused !== undefined) throw new Error(`${fieldOwner} stores ${JSON.stringify(refused)}, which ${target} does not accept unchanged`);
      if (finite === undefined && !stepManualFieldFitsLeaf(field, leaf)) {
        throw new Error(`${fieldOwner} stores ${field.kind} facts, which ${target} does not provably accept unchanged`);
      }
      if (field.optional === true && !schemaAcceptsUnchanged(leaf, null) && !z.core.safeParse(leaf, undefined).success) {
        throw new Error(`${fieldOwner} is optional, but "${field.replaces.nodeId}.${field.replaces.path}" accepts neither null nor absence`);
      }
    }
    specs.push(Object.freeze({
      step: category.key, form, produces: Object.freeze({ ...manual.produces }),
      ...(manual.off === undefined ? {} : { off: manual.off }),
      ...(manual.stop === undefined ? {} : { stop: manual.stop }),
      ...(manual.ownStartOnly === undefined ? {} : { ownStartOnly: manual.ownStartOnly }),
      ...(manual.skips === undefined ? {} : { skips: Object.freeze([...manual.skips]) }),
      ...(manual.refine === undefined ? {} : { refine: manual.refine }),
      ...(manual.bindInput === undefined ? {} : { bindInput: manual.bindInput }),
      ...(manual.withholdsBoundInput === undefined ? {} : { withholdsBoundInput: manual.withholdsBoundInput }),
      ...(manual.allowsChildFanOut === undefined ? {} : { allowsChildFanOut: manual.allowsChildFanOut }),
      ...(manual.skipsGatesAndTransactions === undefined ? {} : { skipsGatesAndTransactions: manual.skipsGatesAndTransactions }),
      ...(manual.orderOnlyReaders === undefined ? {} : { orderOnlyReaders: Object.freeze([...manual.orderOnlyReaders]) }),
      ...(manual.alsoSkips === undefined ? {} : { alsoSkips: Object.freeze([...manual.alsoSkips]) }),
    }));
  }
  return Object.freeze(specs);
}

/** One row per timeline step unless the workflow declares rows; declared rows cover every node of the served workflow's own steps exactly once.
 * A child member or target names a workflow this definition delegates to; its steps are checked once the child is bound. */
export function deriveStartRows(
  id: string,
  nodes: readonly RuntimeFlowNode[],
  timeline: readonly Readonly<{ key: string; label: string; nodes: readonly Readonly<{ id: string }>[] }>[],
  switchable: ReadonlySet<string>,
  declared: readonly StartRowDeclaration[] | undefined,
  stopping: ReadonlySet<string>,
): readonly StartRowDeclaration[] {
  if (declared === undefined) {
    return Object.freeze(timeline.map((step): StartRowDeclaration => deepFreeze({
      key: step.key, label: step.label, members: [{ step: step.key }],
      ...(switchable.has(step.key) ? { target: { step: step.key } } : {}),
    })));
  }
  const rows = declared.map((row) => StartRowDeclarationSchema.parse(row));
  const stepByKey = new Map(timeline.map((step) => [step.key, step]));
  const covered = new Map<string, string>();
  const targeted = new Map<string, string>();
  const cover = (row: string, unit: string): void => {
    const other = covered.get(unit);
    if (other !== undefined) throw new Error(`${id}: start rows "${other}" and "${row}" both show ${unit}`);
    covered.set(unit, row);
  };
  const keys = new Set<string>();
  const labels = new Set<string>();
  const delegated = new Set(nodes.flatMap((node) => node.kind === "child-run" ? [String(node.target.id)] : []));
  const delegatedOrThrow = (row: string, workflow: string, role: "names" | "targets"): void => {
    if (!delegated.has(workflow)) throw new Error(`${id}: start row "${row}" ${role} child workflow "${workflow}", which this workflow does not delegate to`);
  };
  for (const row of rows) {
    if (keys.has(row.key)) throw new Error(`${id}: start row key "${row.key}" is declared twice`);
    if (labels.has(row.label)) throw new Error(`${id}: start row label "${row.label}" is declared twice`);
    keys.add(row.key);
    labels.add(row.label);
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
    if (row.target === undefined) continue;
    const { workflow, step: target } = row.target;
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
  for (const step of timeline) {
    for (const { id: nodeId } of step.nodes) {
      const node = nodeByIdOrThrow(id, nodes, NodeIdSchema.parse(nodeId), "start rows");
      const units = node.kind === "transaction" ? [`the prepare phase of node "${nodeId}"`, `the commit phase of node "${nodeId}"`] : [`node "${nodeId}"`];
      for (const unit of units) if (!covered.has(unit)) throw new Error(`${id}: no start row shows ${unit} of step "${step.key}"`);
    }
    if (switchable.has(step.key) && !targeted.has(`step "${step.key}"`)) throw new Error(`${id}: step "${step.key}" can be switched off, but no start row targets it`);
  }
  return Object.freeze(rows.map((row) => deepFreeze(row)));
}

// A declared timeline is exhaustive and assigns each node one category.
export function deriveTimeline(
  id: string,
  nodes: readonly RuntimeFlowNode[],
  declared: readonly Readonly<{ key: string; label: string; selection?: Readonly<{ inputField: string; selectedWhen: boolean }>; description?: string;
    operatorFields?: readonly WorkflowOperatorField[]; system?: z.input<typeof BrowserSystemIdSchema> | "local"; nodes: readonly string[] }>[] | undefined,
): readonly TimelineCategoryProjection[] {
  if (declared === undefined) {
    // The per-node default's key is the NODE ID (the kebab anchor the nodes are already named by);
    // deriving from the label instead would invent a second spelling of a name the graph already owns.
    return Object.freeze(nodes.map((node) => TimelineCategoryProjectionSchema.parse({
      key: String(node.id),
      label: runtimeNodeLabel(node),
      nodes: [{ id: node.id, label: runtimeNodeLabel(node) }],
    })));
  }
  const labelByNode = new Map(nodes.map((node) => [String(node.id), runtimeNodeLabel(node)]));
  const seen = new Set<string>();
  const categories = declared.map((category) => {
    const parsed = TimelineCategorySpecSchema.parse(category);
    for (const field of parsed.operatorFields ?? []) for (const source of field.sources) {
      if (!parsed.nodes.includes(source.nodeId)) throw new Error(`${id}: operator field "${field.label}" reads outside its timeline group`);
      const node = nodeByIdOrThrow(id, nodes, source.nodeId, `operator field "${field.label}"`);
      if (node.kind !== "task") throw new Error(`${id}: operator field "${field.label}" requires a task source`);
      assertSchemaOffersCollectionPath(node.uses[source.kind], source.fieldPath, `${id}: operator field "${field.label}"`);
    }
    return TimelineCategoryProjectionSchema.parse({
      key: parsed.key,
      label: parsed.label,
      ...(parsed.description === undefined ? {} : { description: parsed.description }),
      ...(parsed.system === undefined ? {} : { system: parsed.system }),
      ...(parsed.selection === undefined ? {} : { selection: parsed.selection }),
      ...(parsed.operatorFields === undefined ? {} : { operatorFields: parsed.operatorFields }),
      nodes: parsed.nodes.map((nodeId) => {
        const label = labelByNode.get(String(nodeId));
        if (label === undefined) {
          throw new Error(`${id}: timeline category "${parsed.label}" names undeclared node ${String(nodeId)}`);
        }
        if (seen.has(String(nodeId))) {
          throw new Error(`${id}: timeline categories name node ${String(nodeId)} twice`);
        }
        seen.add(String(nodeId));
        return { id: nodeId, label };
      }),
    });
  });
  const missing = nodes.map((node) => String(node.id)).filter((nodeId) => !seen.has(nodeId));
  if (missing.length > 0) {
    throw new Error(
      `${id}: a declared timeline is exhaustive and this one does not cover: ${missing.join(", ")}`,
    );
  }
  assertUnique(id, "timeline category keys", categories.map((category) => category.key));
  assertUnique(id, "timeline category labels", categories.map((category) => category.label));
  return Object.freeze(categories);
}

// A declared list is exhaustive; an undeclared list is empty.
export function deriveNodePurposes(
  id: string,
  nodes: readonly RuntimeFlowNode[],
  declared: readonly Readonly<{ nodeId: string; purpose: string }>[] | undefined,
): readonly NodePurposeSpec[] {
  if (declared === undefined) return Object.freeze([]);
  const known = new Set(nodes.map((node) => String(node.id)));
  const seen = new Set<string>();
  const purposes = declared.map((entry) => {
    const parsed = NodePurposeSpecSchema.parse(entry);
    if (!known.has(String(parsed.nodeId))) {
      throw new Error(`${id}: node purpose names undeclared node ${String(parsed.nodeId)}`);
    }
    if (seen.has(String(parsed.nodeId))) {
      throw new Error(`${id}: node purposes name node ${String(parsed.nodeId)} twice`);
    }
    seen.add(String(parsed.nodeId));
    return parsed;
  });
  const missing = nodes.map((node) => String(node.id)).filter((nodeId) => !seen.has(nodeId));
  if (missing.length > 0) {
    throw new Error(
      `${id}: a declared node-purpose list is exhaustive and this one does not cover: ${missing.join(", ")}`,
    );
  }
  return Object.freeze(purposes);
}

export function deriveGates(nodes: readonly RuntimeFlowNode[]): readonly GateProjectionDefinition[] {
  return Object.freeze(nodes.filter((node) => node.kind === "gate").map((node) =>
    GateProjectionDefinitionSchema.parse({
      nodeId: node.id,
      label: node.label,
      ...(node.statusKey === undefined ? {} : { statusKey: node.statusKey }),
      resolvedBy: node.resolvedBy,
    })));
}

export function assertUnique(id: string, label: string, values: readonly string[]): void {
  if (new Set(values).size !== values.length) throw new Error(`${id}: ${label} must be unique`);
}

export function nodeByIdOrThrow(
  id: string,
  nodes: readonly RuntimeFlowNode[],
  nodeId: string,
  owner: string,
): RuntimeFlowNode {
  const node = nodes.find((candidate) => candidate.id === NodeIdSchema.parse(nodeId));
  if (node === undefined) throw new Error(`${id}: ${owner} names undeclared node ${nodeId}`);
  return node;
}

export function isPreviewBoundary(node: RuntimeFlowNode): boolean {
  return node.kind === "transaction" || (node.kind === "task" && node.dryRun === "stop-before-publish");
}

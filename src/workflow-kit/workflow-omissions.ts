import { z } from "zod";
import type { RuntimeFlowNode } from "../models/workflow/graph.js";
import { schemaAcceptsUnchanged, valueLeafSchemaForManual, valueLeafSchemas } from "../models/workflow/rerun-values.js";
import {
  StepOmissionFormSchema,
  stepManualFieldFitsLeaf,
  stepManualFiniteFacts,
  type StepOmissionForm,
  type StepManualDeclaration,
  type StepOmissionSpec,
} from "../models/workflow/step-omission.js";
import { NodeIdSchema } from "../rules/identity/ids.js";
import { nodeByIdOrThrow, isPreviewBoundary } from "./workflow-projections.js";

function selectedByOneInputCondition(id: string, nodes: readonly RuntimeFlowNode[], members: readonly string[], owner: string): boolean {
  const memberNodes = members.map((member) => nodeByIdOrThrow(id, nodes, NodeIdSchema.parse(member), owner));
  const condition = memberNodes[0]?.kind === "task" ? memberNodes[0].when : undefined;
  return condition !== undefined
    && (condition.kind === "is-true" || condition.kind === "is-false")
    && condition.of.from === "input"
    && !String(condition.of.path).includes(".")
    && memberNodes.every((node) => node.kind === "task" && JSON.stringify(node.when) === JSON.stringify(condition));
}

interface OmissionContext {
  id: string;
  owner: string;
  nodes: readonly RuntimeFlowNode[];
  manual: StepManualDeclaration;
  members: ReadonlySet<string>;
}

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
    const context = { id, nodes, manual, members, owner };
    assertProducers(context);
    const skips = omissionSkips(context, form);
    const skipped = new Set(skips);
    const kept = new Set(manual.keeps);
    for (const member of kept) assertKept(context, member, skipped);
    const switchable = category.selection !== undefined || selectedByOneInputCondition(id, nodes, category.nodes, owner);
    assertRemaining(context, category.nodes, switchable, { skipped, kept });
    for (const dependent of manual.alsoSkips ?? []) {
      if (dependent === category.key || declaredSteps.get(dependent) === undefined) {
        throw new Error(`${id}: ${owner} also skips "${dependent}", which must be another omittable step`);
      }
    }
    for (const field of form.fields) assertReplacement(context, field);
    specs.push(omissionSpec(category.key, form, manual));
  }
  return Object.freeze(specs);
}

function assertProducers({ id, nodes, manual, members, owner }: OmissionContext): void {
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
}

function omissionSkips(context: OmissionContext, form: StepOmissionForm) {
  const { id, owner, manual } = context;
  const skips = manual.skips ?? [];
  if (manual.stop !== undefined
    && (manual.off !== "values" || manual.stop.trim() === "" || form.fields.length !== 0 || Object.keys(manual.produces).length !== 0 || skips.length === 0)) {
    throw new Error(`${id}: ${owner} can only stop with no typed values and at least one skipped node`);
  }
  if (manual.stop === undefined && manual.off !== undefined && (manual.off === "manual") !== (form.fields.length === 0)) {
    throw new Error(`${id}: ${owner} requires fields exactly when off takes values`);
  }
  if (new Set(skips).size !== skips.length) throw new Error(`${id}: ${owner} skips a node twice`);
  for (const skipped of skips) assertSkip(context, skipped, skips);
  return skips;
}

function assertSkip(context: OmissionContext, skipped: string, skips: readonly string[]): void {
  const { id, nodes, manual, members, owner } = context;
  if (!members.has(skipped)) throw new Error(`${id}: ${owner} skips node "${skipped}", which is not a member of that step`);
  if (Object.hasOwn(manual.produces, skipped)) throw new Error(`${id}: ${owner} both produces and skips node "${skipped}"`);
  const node = nodeByIdOrThrow(id, nodes, NodeIdSchema.parse(skipped), owner);
  assertSkippable(context, node, skipped);
  if (node.kind === "branch") {
    for (const target of Object.values(node.cases).flat()) {
      if (skips.some(member => member === target)) continue;
      const dependent = nodeByIdOrThrow(id, nodes, target, owner);
      if (manual.orderOnlyReaders?.includes(target) !== true && dependent.dependsOn.some(id => skips.includes(id))) continue;
      throw new Error(`${id}: ${owner} skips branch "${skipped}" but "${target}" would still run`);
    }
  }
}

function assertSkippable({ id, owner, manual }: OmissionContext, node: RuntimeFlowNode, skipped: string): void {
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
}

function assertKept(context: OmissionContext, member: string, skipped: ReadonlySet<string>): void {
  const { id, nodes, manual, members, owner } = context;
  const node = nodeByIdOrThrow(id, nodes, NodeIdSchema.parse(member), owner);
  const operatorGate = isOperatorGate(node, manual);
  const ingressRead = isIngressRead(node, nodes, manual);
  const validation = isValidation(node, manual);
  const inputBacked = isInputBacked(node, manual);
  if (manual.off !== "values" || !members.has(member) || skipped.has(member) || Object.hasOwn(manual.produces, member)
    || !operatorGate && !ingressRead && !validation && !inputBacked) {
    throw new Error(`${id}: ${owner} can only keep an ingress read, operator gate, local validation, or input-backed reader`);
  }
}

function isIngressRead(node: RuntimeFlowNode, nodes: readonly RuntimeFlowNode[], manual: StepManualDeclaration): boolean {
  return node.kind === "task" && node.dependsOn.length === 0 && node.replay === "always-rerun"
    && node.uses.subject.kind === "none" && (node.uses.providers?.length ?? 0) > 0 && node.uses.artifacts === undefined
    && !isPreviewBoundary(node) && nodes.some(candidate => Object.hasOwn(manual.produces, candidate.id) && candidate.dependsOn.includes(node.id));
}

function isValidation(node: RuntimeFlowNode, manual: StepManualDeclaration): boolean {
  return node.kind === "task" && node.uses.id.startsWith("workflow:") && node.uses.provenance.default === "derived"
    && node.uses.subject.kind === "none" && node.uses.artifacts === undefined && !isPreviewBoundary(node)
    && node.dependsOn.some(dependency => Object.hasOwn(manual.produces, dependency));
}

function isInputBacked(node: RuntimeFlowNode, manual: StepManualDeclaration): boolean {
  return manual.bindInput !== undefined && (node.kind === "child-run"
    || node.kind === "task" && !isPreviewBoundary(node) && !node.uses.providers?.length
      && node.uses.subject.kind === "none");
}

function assertRemaining(
  { id, nodes, manual, members, owner }: OmissionContext, categoryNodes: readonly string[], switchable: boolean,
  { skipped, kept }: { skipped: ReadonlySet<string>; kept: ReadonlySet<string> },
): void {
  for (const member of categoryNodes) {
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
}

function assertReplacement({ id, nodes, manual, owner }: OmissionContext, field: StepOmissionForm["fields"][number]): void {
  if (field.replaces === undefined) return;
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

function omissionSpec(step: string, form: StepOmissionForm, manual: StepManualDeclaration): StepOmissionSpec {
  return Object.freeze({
    step, form, produces: Object.freeze({ ...manual.produces }),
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
  });
}

function isOperatorGate(node: RuntimeFlowNode, manual: StepManualDeclaration): boolean {
  return node.kind === "gate" && node.resolvedBy === "operator" && (node.dependsOn.length === 0
    || node.when?.of.from === "node" && node.dependsOn.length === 1 && Object.hasOwn(manual.produces, node.when.of.nodeId));
}

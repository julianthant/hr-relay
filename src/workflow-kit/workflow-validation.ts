import type { z } from "zod";
import { BrowserSystemIdSchema, ScenarioIdSchema } from "../rules/identity/ids.js";
import type { ScenarioId } from "../rules/identity/ids.js";
import { SecretNameSchema } from "../models/config/secret-names.js";
import { assertAuditedCanonicalInput } from "../models/workflow/canonical-input.js";
import type { CompletionProgram } from "../models/workflow/completion.js";
import { CoordinatorPolicySchema } from "../models/workflow/completion.js";
import type { GraphNodeBase, RuntimeFlowNode } from "../models/workflow/graph.js";
import { WorkflowSurfacesSchema } from "../models/workflow/ingress.js";
import {
  EnqueuePolicySchema,
  IconNameSchema,
  InputSubjectSchema,
  SurfaceShapeSchema,
  VerdictDefinitionSchema,
  WorkflowActionPolicySchema,
  WorkflowCapabilitiesSchema,
  WorkflowCategorySchema,
  WorkflowCodeSchema,
} from "../models/workflow/presentation.js";
import { assertContractBoundarySchema } from "../models/validation/contract-boundary.js";
import type { AnyNodeEntry } from "./flow.js";
import { assertUnique, contractsOf, deriveGates, deriveSteps, isPreviewBoundary, runtimeNodes } from "./workflow-projections.js";
import type { AnyWorkflowDescriptor, WorkflowDescriptorSpec, WorkflowDryRunSupport } from "./workflow.js";
import { assertWorkflowInputs } from "./workflow-inputs.js";
import { assertProjectionSources } from "./workflow-sources.js";
import type { parseWorkbookRequirement } from "./workflow-authoring.js";

type ProjectionKeys = "details" | "subjectProjection" | "artifactProjections";

export type Declaration<I extends z.ZodType> = Omit<WorkflowDescriptorSpec<
  I, z.ZodType, readonly GraphNodeBase[], CompletionProgram | undefined, Readonly<Record<string, AnyNodeEntry>>, readonly string[]
>, "flow" | "completion" | ProjectionKeys> & Pick<AnyWorkflowDescriptor, ProjectionKeys> & {
  readonly flow: { readonly input: I; readonly nodes: readonly GraphNodeBase[]; readonly result: { readonly schema: z.ZodType } };
};

function systemOf(taskId: string): string {
  return taskId.slice(0, taskId.indexOf("/"));
}

function assertContractPlacement(id: string, nodes: readonly RuntimeFlowNode[]): void {
  for (const node of nodes) {
    if (node.kind === "task") {
      const effect: string = node.uses.effect;
      if (effect !== "read") {
        throw new Error(`${id}: step ${node.id} uses a ${effect} contract; only transactions may`);
      }
    }
    if (node.kind !== "transaction") continue;
    if (node.prepare.uses.effect !== "prepare") {
      throw new Error(`${id}: transaction ${node.id} prepare arm is not a prepare contract`);
    }
    if (node.commit.uses.effect !== "commit") {
      throw new Error(`${id}: transaction ${node.id} commit arm is not a commit contract`);
    }
    if (systemOf(node.prepare.uses.id) !== systemOf(node.commit.uses.id)) {
      throw new Error(`${id}: transaction ${node.id} pairs arms from two systems`);
    }
  }
}

function deriveDryRunSupport(nodes: readonly RuntimeFlowNode[]): Exclude<WorkflowDryRunSupport, { firstDelegationNodeId: string } | { workflowId: string }> {
  const first = nodes.find(isPreviewBoundary);
  if (first === undefined) return Object.freeze({ state: "unsupported", reason: "no-transaction-node" });
  for (const node of nodes) {
    if (node.kind === "transaction" && node.dryRun !== "stop-after-prepare") {
      return Object.freeze({ state: "unsupported", reason: "node-declares-unsupported", nodeId: String(node.id) });
    }
  }
  return Object.freeze(first.kind === "transaction"
    ? { state: "supported", firstTransactionNodeId: String(first.id) }
    : { state: "supported", firstPublicationNodeId: String(first.id) });
}

function assertMetadata<I extends z.ZodType>(id: string, spec: Declaration<I>) {
  if (!WorkflowCodeSchema.safeParse(spec.code).success) {
    throw new Error(`${id}: code must be two to four lowercase letters`);
  }
  if (spec.label.trim().length === 0) throw new Error(`${id}: label is required`);
  if (!Number.isInteger(spec.version) || spec.version < 1) {
    throw new Error(`${id}: version must be a positive integer`);
  }
  IconNameSchema.parse(spec.icon);
  WorkflowCategorySchema.parse(spec.category);
  SurfaceShapeSchema.parse(spec.surface);
  EnqueuePolicySchema.parse(spec.enqueue);
  WorkflowActionPolicySchema.parse(spec.actions);
  WorkflowSurfacesSchema.parse(spec.surfaces);
  if (spec.capabilities !== undefined) WorkflowCapabilitiesSchema.parse(spec.capabilities);
  if (spec.coordinator !== undefined) CoordinatorPolicySchema.parse(spec.coordinator);
  if (typeof spec.inputSubject === "string") InputSubjectSchema.parse(spec.inputSubject);
  assertAuditedCanonicalInput(spec.canonicalInput);
}

function graphProjections<I extends z.ZodType>(id: string, spec: Declaration<I>, nodes: readonly RuntimeFlowNode[]) {
  assertContractPlacement(id, nodes);

  assertContractBoundarySchema(spec.flow.result.schema, `${id}: workflow result`);
  for (const node of nodes) {
    if (node.kind === "gate") assertContractBoundarySchema(node.result, `${id}: gate ${node.id} result`);
  }

  const steps = deriveSteps(nodes);
  assertUnique(id, "step keys", steps.map((step) => step.key));
  const gates = deriveGates(nodes);
  assertUnique(id, "gate node ids", gates.map((gate) => gate.nodeId));
  assertUnique(
    id,
    "gate status keys",
    gates.flatMap((gate) => gate.statusKey === undefined ? [] : [gate.statusKey]),
  );

  for (const verdict of spec.verdicts ?? []) VerdictDefinitionSchema.parse(verdict);
  assertUnique(id, "verdict keys", (spec.verdicts ?? []).map((verdict) => verdict.key));
  return { steps, gates };
}

function projectScenarios<I extends z.ZodType>(id: string, spec: Declaration<I>, nodes: readonly RuntimeFlowNode[]) {
  const [firstScenario, ...restScenarios] = spec.scenarios;
  const declaredScenarios: readonly [ScenarioId, ...ScenarioId[]] = [
    ScenarioIdSchema.parse(firstScenario),
    ...restScenarios.map((scenario) => ScenarioIdSchema.parse(scenario)),
  ];
  assertUnique(id, "scenarios", declaredScenarios);

  const contracts = nodes.flatMap(contractsOf);
  const scenarios = Object.freeze([...new Set([
    ...declaredScenarios,
    ...contracts.flatMap((contract) => contract.scenarios.map((scenario) => ScenarioIdSchema.parse(scenario))),
  ])]);
  const systems = Object.freeze([...new Set(contracts
    .map((contract) => systemOf(contract.id))
    .filter((system) => BrowserSystemIdSchema.safeParse(system).success))].sort());
  const requires = Object.freeze([...new Set(contracts
    .flatMap((contract) => contract.requires ?? [])
    .map((name) => SecretNameSchema.parse(name)))].sort());

  const dryRun = deriveDryRunSupport(nodes);
  return { declaredScenarios, contracts, scenarios, systems, requires, dryRun };
}

export function validateDeclaration<I extends z.ZodType>(id: string, spec: Declaration<I>, workbook: ReturnType<typeof parseWorkbookRequirement>) {
  assertMetadata(id, spec);
  const nodes = runtimeNodes(spec.flow.nodes);
  const { steps, gates } = graphProjections(id, spec, nodes);
  assertProjectionSources({ id, nodes }, spec, workbook, deriveDryRunSupport);
  assertWorkflowInputs(id, spec);
  const scenarios = projectScenarios(id, spec, nodes);
  for (const [name, surface] of [["inputRun", spec.surfaces.inputRun], ["uploadRun", spec.surfaces.uploadRun]] as const) {
    if (surface !== undefined && "supportsDryRun" in surface) {
      throw new Error(
        `${id}: surfaces.${name}.supportsDryRun is derived from the graph and cannot be authored; `
        + "delete it — whether this workflow can be previewed is decided by its preview boundary nodes",
      );
    }
  }
  return { ...scenarios, steps, gates, nodes };
}

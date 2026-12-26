import type { RunPreviewResult, RunResultRecord } from "../models/run/result.js";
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
import { type BrowserSystemIdSchema, NodeIdSchema } from "../rules/identity/ids.js";
import { TransactionOutcomeSchema } from "../rules/write-safety/write-safety-primitives.js";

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

export function outputSchemaOf(node: RuntimeFlowNode): z.ZodType | undefined {
  switch (node.kind) {
    case "task": return node.uses.output;
    case "transaction": return node.commit.uses.output;
    case "gate": return node.result;
    default: return undefined;
  }
}

type TerminalEvidenceBinding = Readonly<{
  checkpointSchema: z.ZodType;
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
export function deriveTimeline(
  id: string,
  nodes: readonly RuntimeFlowNode[],
  declared: readonly Readonly<{ key: string; label: string; selection?: Readonly<{ inputField: string; selectedWhen: boolean }>; description?: string;
    operatorFields?: readonly WorkflowOperatorField[]; system?: z.input<typeof BrowserSystemIdSchema> | "local"; nodes: readonly string[] }>[] | undefined,
): readonly TimelineCategoryProjection[] {
  if (declared === undefined) {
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
    assertOperatorFields(id, nodes, parsed);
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

function assertOperatorFields(id: string, nodes: readonly RuntimeFlowNode[], parsed: z.output<typeof TimelineCategorySpecSchema>): void {
  for (const field of parsed.operatorFields ?? []) for (const source of field.sources) {
    if (!parsed.nodes.includes(source.nodeId)) throw new Error(`${id}: operator field "${field.label}" reads outside its timeline group`);
    const node = nodeByIdOrThrow(id, nodes, source.nodeId, `operator field "${field.label}"`);
    if (node.kind !== "task") throw new Error(`${id}: operator field "${field.label}" requires a task source`);
    assertSchemaOffersCollectionPath(node.uses[source.kind], source.fieldPath, `${id}: operator field "${field.label}"`);
  }
}

type SavePreview = Readonly<{ nodeId: string; state: "previewed"; date?: { label: string; value: string } }>
  | Readonly<{ nodeId: string; state: "skipped"; reason: string }>
  | Readonly<{ nodeId: string; state: "unavailable" }>;

export type PreviewPresentation = (preview: RunPreviewResult, result: RunResultRecord, read: (nodeId: string) => unknown) => SavePreview | undefined;

import type { z } from "zod";
import type { RuntimeFlowNode } from "../models/workflow/graph.js";
import {
  ArtifactSinkIdSchema,
  DetailProjectionSpecRuntimeSchema,
  DurableArtifactProjectionSpecRuntimeSchema,
  SubjectProjectionSpecRuntimeSchema,
  OutcomeProjectionSchema,
  ResultTitleProjectionSchema,
  ResultSubtitleProjectionSchema,
} from "../models/workflow/presentation.js";
import { queueSourcesOf } from "../models/workflow/presentation-projections.js";
import { contractSchemaLeaves, assertSchemaOffersCollectionPath, assertSchemaOffersPath, assertSchemaOwnsPath } from "../models/validation/contract-boundary.js";
import { assertUnique, isPreviewBoundary, nodeByIdOrThrow, outputSchemaOf } from "./workflow-projections.js";
import type { WorkflowDryRunSupport } from "./workflow.js";
import type { Declaration } from "./workflow-validation.js";
import type { parseWorkbookRequirement } from "./workflow-authoring.js";

interface Graph {
  id: string;
  nodes: readonly RuntimeFlowNode[];
}

function assertNodeFieldPath(
  { id, nodes }: Graph,
  [nodeId, fieldPath]: readonly [string, string],
  owner: string,
  unionRule: "owns" | "offers" | "lists" = "owns",
): void {
  const node = nodeByIdOrThrow(id, nodes, nodeId, owner);
  const schema = outputSchemaOf(node);
  if (schema === undefined) {
    throw new Error(`${id}: ${owner} reads ${node.kind} node ${nodeId}, which owns no output schema`);
  }
  const check = { owns: assertSchemaOwnsPath, offers: assertSchemaOffersPath, lists: assertSchemaOffersCollectionPath }[unionRule];
  check(schema, fieldPath, `${id}: ${owner}`);
}

export function assertProjectionSources<I extends z.ZodType>(
  graph: Graph, spec: Declaration<I>, workbook: ReturnType<typeof parseWorkbookRequirement>,
  deriveDryRunSupport: (nodes: readonly RuntimeFlowNode[]) => WorkflowDryRunSupport,
): void {
  const { id, nodes } = graph;
  assertConditions(graph, spec, workbook);
  assertDetails(graph, spec);
  assertResultFields(id, spec);
  assertSubject(graph, spec);
  assertEditData(graph, spec);
  assertArtifacts(graph, spec);
  const publications = nodes.filter(node => node.kind === "task" && node.dryRun === "stop-before-publish");
  for (const node of publications) {
    if (node.kind === "task" && (node.uses.providers ?? []).length === 0) {
      throw new Error(`${id}: node "${node.id}" declares dryRun "stop-before-publish" but its contract declares no provider to stop before`);
    }
  }
  if (deriveDryRunSupport(nodes).state === "supported") assertArtifactBoundaries(graph, spec);
  if ((spec.artifactProjections ?? []).filter(projection => projection.sink === "documents-file").length > 1) throw new Error(`${id} may publish only one named document artifact per run`);
  assertUnique(id, "artifact projection ids", (spec.artifactProjections ?? []).map((entry) => entry.id));
}

function assertConditions<I extends z.ZodType>(graph: Graph, spec: Declaration<I>, workbook: ReturnType<typeof parseWorkbookRequirement>): void {
  const { id, nodes } = graph;
  for (const node of nodes) {
    if ((node.kind !== "task" && !(node.kind === "gate" && node.resolvedBy === "operator")) || node.when === undefined) continue;
    const condition = node.when;
    const rule = condition.kind === "is-present" || condition.kind === "is-absent"
      ? "offers" as const
      : "owns" as const;
    const owner = `node "${String(node.id)}" when`;
    if (condition.of.from === "input") {
      if (rule === "offers") assertSchemaOffersPath(spec.flow.input, String(condition.of.path), `${id}: ${owner}`);
      else assertSchemaOwnsPath(spec.flow.input, String(condition.of.path), `${id}: ${owner}`);
      continue;
    }
    if (condition.of.from === "reference") {
      assertWorkbookSource(id, owner, condition.of.typeId, workbook);
      continue;
    }
    const upstream = String(condition.of.nodeId);
    if (!node.dependsOn.map(String).includes(upstream)) {
      throw new Error(
        `${id}: ${owner} reads node ${upstream}, which it does not depend on — `
        + "the condition would be evaluated before that node had an answer",
      );
    }
    assertNodeFieldPath(graph, [upstream, String(condition.of.path)], owner, rule);
  }
}

function assertQueueFact<I extends z.ZodType>(graph: Graph, detail: Declaration<I>["details"][number]): void {
  const { queue, display, when, key } = detail;
  if (queue === undefined) return;
  const { id } = graph;
  if (queueSourcesOf(detail).length === 0) throw new Error(`${id}: Queue fact "${key}" names no step that proves it`);
  if (when !== undefined || display === "badge" || display === "person-name") throw new Error(`${id}: Queue fact "${key}" must be a plain value`);
  if (queue.groupable === true && (display === "eid" || display === "date")) throw new Error(`${id}: Queue fact "${key}" cannot group people`);
  for (const { nodeId, fieldPath, only, provenWhen } of queue.from ?? []) {
    if (only !== undefined) assertNodeFieldPath(graph, [nodeId, `${fieldPath}.${only}`], `Queue fact "${key}"`, "lists");
    for (const path of provenWhen === undefined ? [fieldPath] : [fieldPath, provenWhen.fieldPath]) assertNodeFieldPath(graph, [nodeId, path], `Queue fact "${key}"`, "offers");
  }
}

function assertDetails<I extends z.ZodType>(graph: Graph, spec: Declaration<I>): void {
  const { id } = graph;
  for (const detail of spec.details) {
    DetailProjectionSpecRuntimeSchema.parse(detail);
    assertQueueFact(graph, detail);
    if ("nodeId" in detail.source) assertNodeFieldPath(graph, [detail.source.nodeId, detail.source.fieldPath], `detail "${detail.key}"`);
    else if (detail.source.kind === "result") assertSchemaOwnsPath(spec.flow.result.schema, detail.source.fieldPath, `${id}: detail "${detail.key}" result`);
    if (detail.when !== undefined) assertSchemaOwnsPath(detail.when.source.kind === "input" ? spec.canonicalInput : spec.flow.result.schema,
      detail.when.source.fieldPath, `${id}: detail "${detail.key}" condition`);
  }
  assertUnique(id, "Queue fact positions", spec.details.flatMap(({ queue }) => queue === undefined ? [] : [String(queue.order)]));
  assertUnique(id, "detail keys", spec.details.map((detail) => detail.key));
}

function assertResultFields<I extends z.ZodType>(id: string, spec: Declaration<I>) {
  if (spec.outcomeProjection !== undefined) {
    const projection = OutcomeProjectionSchema.parse(spec.outcomeProjection);
    const owner = `${id}: result outcome projection`;
    assertSchemaOwnsPath(spec.flow.result.schema, projection.fieldPath, owner);
    const leaf = contractSchemaLeaves(spec.flow.result.schema).find(entry => entry.path === projection.fieldPath);
    if (leaf === undefined || !["string", "enum", "literal"].includes(leaf.kind)) {
      throw new Error(`${owner} must name a string outcome field`);
    }
    const vocabulary = leaf.options;
    if (vocabulary !== undefined && projection.cases.some(entry => !vocabulary.includes(entry.value))) {
      throw new Error(`${owner} contains a value outside the result field vocabulary`);
    }
  }
  if (spec.titleProjection !== undefined) {
    ResultTitleProjectionSchema.parse(spec.titleProjection);
    assertSchemaOwnsPath(spec.flow.result.schema, spec.titleProjection.fieldPath, `${id}: result title projection`);
    const leaf = contractSchemaLeaves(spec.flow.result.schema).find(entry => entry.path === spec.titleProjection?.fieldPath);
    if (leaf === undefined || leaf.kind !== "string") throw new Error(`${id}: result title projection must name a string field`);
  }
  if (spec.subtitleProjection !== undefined) {
    ResultSubtitleProjectionSchema.parse(spec.subtitleProjection);
    assertSchemaOwnsPath(spec.flow.result.schema, spec.subtitleProjection.fieldPath, `${id}: result subtitle projection`);
  }
}

function assertSubject<I extends z.ZodType>(graph: Graph, spec: Declaration<I>): void {
  if (spec.subjectProjection !== undefined) {
    SubjectProjectionSpecRuntimeSchema.parse(spec.subjectProjection);
    assertNodeFieldPath(graph, [spec.subjectProjection.nodeId, spec.subjectProjection.fieldPath], "subject projection", "offers");
    if (spec.subjectProjection.eidFieldPath !== undefined) {
      assertNodeFieldPath(graph, [spec.subjectProjection.nodeId, spec.subjectProjection.eidFieldPath], "subject EID projection", "offers");
    }
  }
}

function assertEditData<I extends z.ZodType>(graph: Graph, spec: Declaration<I>): void {
  const { id, nodes } = graph;
  const editData = spec.capabilities?.editData;
  if (typeof editData === "object") {
    for (const field of editData.fields) {
      const owner = nodeByIdOrThrow(id, nodes, field.nodeId, "editData field");
      if (owner.kind !== "task") {
        throw new Error(
          `${id}: editData field "${field.fieldPath}" names node "${String(field.nodeId)}" of kind `
          + `"${owner.kind}"; only a read task node's output is correctable — write proofs never are`,
        );
      }
      if (owner.replay !== "checkpoint") {
        throw new Error(
          `${id}: editData field "${field.fieldPath}" names node "${String(field.nodeId)}" with replay `
          + `"${owner.replay}"; only a checkpoint-replayed node's recorded output is correctable — `
          + "an always-rerun node takes its value from the live read",
        );
      }
      assertNodeFieldPath(graph, [field.nodeId, field.fieldPath], "editData field", "offers");
    }
  }
}

function assertArtifacts<I extends z.ZodType>(graph: Graph, spec: Declaration<I>): void {
  const { id, nodes } = graph;
  for (const projection of spec.artifactProjections ?? []) {
    DurableArtifactProjectionSpecRuntimeSchema.parse(projection);
    ArtifactSinkIdSchema.parse(projection.sink);
    const owner = `artifact projection "${projection.id}"`;
    assertNodeFieldPath(graph, [projection.source.nodeId, projection.source.fieldPath], owner);
    const node = nodeByIdOrThrow(id, nodes, projection.source.nodeId, owner);
    const schema = outputSchemaOf(node);
    if (schema === undefined) throw new Error(`${id}: ${owner} reads a node with no output schema`);
    for (const keyField of projection.keyFields) {
      assertSchemaOwnsPath(schema, keyField, `${id}: ${owner} key field`);
    }
  }
}

function assertArtifactBoundaries<I extends z.ZodType>(graph: Graph, spec: Declaration<I>): void {
  const { id, nodes } = graph;
  const boundaries = new Set(nodes.filter(node => isPreviewBoundary(node) && !(node.kind === "task" && node.when !== undefined)).map(node => String(node.id)));
  const behind = new Set<string>();
  for (const node of nodes) {
    if (node.dependsOn.some(dependency => behind.has(String(dependency)) || boundaries.has(String(dependency)))) behind.add(String(node.id));
  }
  for (const projection of spec.artifactProjections ?? []) {
    if (!behind.has(String(projection.source.nodeId))) {
      throw new Error(`${id}: artifact projection "${projection.id}" reads node "${String(projection.source.nodeId)}", which does not depend on an unconditional dry-run preview boundary`);
    }
  }
}

function assertWorkbookSource(id: string, owner: string, typeId: string, workbook: ReturnType<typeof parseWorkbookRequirement>): void {
  if (typeId !== workbook.workbookReference?.id && typeId !== workbook.workbookCheck?.id) {
    throw new Error(`${id}: ${owner} reads picked spreadsheets for undeclared reference ${typeId}`);
  }
}

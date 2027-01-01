import { orderOnlyOmission } from "../../../models/workflow/step-omission.js";
import { admittedJoinMatches } from "../../../rules/workflow/dependencies.js";
import { checkpointRecordKey } from "../../../models/workflow/checkpoint.js";
import { delegationEvidenceOutput, deriveCheckpointOutputDigest, deriveCheckpointProvenanceDigest } from "../../../models/run/result.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { evaluateNodeCondition, nodeConditionDependency } from "../../../models/workflow/node-condition.js";
import { z } from "zod";
import { descriptorRuntimeNodes } from "../../../workflow-kit/workflow.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import type { JsonValue } from "../../../rules/validation/canonical-json.js";
import {
  ContractFieldPathSchema,
} from "../../../models/task/task-contract.js";
import type { RunId } from "../../../rules/identity/ids.js";
import { TaskExecutionIdentitySchema, TaskUpstreamCheckpointEvidenceSchema } from "../../../rules/workflow/task-provenance.js";
import type { TaskProvenanceCollectorInput } from "./task-provenance.js";
import { FactProvenanceSchema } from "../../../models/workflow/checkpoint.js";
import type { FactProvenance } from "../../../models/workflow/checkpoint.js";

type Evidence = z.output<typeof TaskUpstreamCheckpointEvidenceSchema>;
type Child = NonNullable<Evidence["children"]>[number];
type Dependency = Child["results"][number]["dependencies"][number];

export function jsonLeafPaths(value: JsonValue, prefix = ""): readonly string[] {
  if (Array.isArray(value) || value === null || typeof value !== "object") {
    if (prefix.length === 0) throw new Error("task read output must be an object with named provenance fields");
    return [prefix];
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    if (prefix.length === 0) throw new Error("task read output cannot be an empty object");
    return [prefix];
  }
  return entries.flatMap(([key, child]) => jsonLeafPaths(child, prefix.length === 0 ? key : `${prefix}.${key}`));
}

export function checkpointFacts(
  workflowId: string,
  checkpoint: z.output<typeof TaskUpstreamCheckpointEvidenceSchema>["checkpoints"][number],
): readonly FactProvenance[] | string {
  if (checkpoint.workflowId !== workflowId) {
    return `upstream checkpoint ${checkpoint.nodeId} belongs to workflow ${checkpoint.workflowId}, expected ${workflowId}`;
  }
  const leaves = jsonLeafPaths(checkpoint.output.value).map((path) => ContractFieldPathSchema.parse(path));
  const facts = new Map<string, FactProvenance>();
  for (const fact of checkpoint.provenance) {
    if (facts.has(fact.path)) {
      return `upstream checkpoint ${checkpoint.nodeId} has duplicate provenance for ${fact.path}`;
    }
    facts.set(fact.path, fact);
  }
  for (const path of leaves) {
    if (!facts.has(path)) {
      return `upstream checkpoint ${checkpoint.nodeId} has no provenance for output field ${path}`;
    }
  }
  for (const path of facts.keys()) {
    if (!leaves.includes(ContractFieldPathSchema.parse(path))) {
      return `upstream checkpoint ${checkpoint.nodeId} has provenance for undeclared output field ${path}`;
    }
  }
  return Object.freeze([...facts.values()]);
}

function validateCheckpointFacts(workflowId: string, checkpoint: Evidence["checkpoints"][number]) {
  const facts = checkpointFacts(workflowId, checkpoint);
  if (typeof facts === "string") throw new Error(facts);
  return facts;
}

function validateCheckpointSet(
  taskId: string,
  expectedDependencies: readonly string[],
  evidence: z.output<typeof TaskUpstreamCheckpointEvidenceSchema>,
): void {
  const expected = new Set(expectedDependencies);
  const actual = new Set<string>([
    ...evidence.checkpoints.map(({ nodeId }) => nodeId),
    ...evidence.gateResults.map(({ nodeId }) => nodeId),
    ...evidence.skippedGates,
    ...evidence.skippedTasks,
    ...(evidence.children ?? []).map((child) => child.evidence.nodeId),
  ]);
  for (const checkpoint of evidence.checkpoints) {
    if (!expected.has(checkpoint.nodeId)) {
      throw new Error(`task ${taskId} received undeclared upstream checkpoint ${checkpoint.nodeId}`);
    }
  }
  for (const child of evidence.children ?? []) {
    if (!expected.has(child.evidence.nodeId)) throw new Error(`task ${taskId} received undeclared upstream child ${child.evidence.nodeId}`);
  }
  for (const gate of evidence.gateResults) {
    if (!expected.has(gate.nodeId)) {
      throw new Error(`task ${taskId} received undeclared upstream gate result ${gate.gateId}`);
    }
  }
  for (const gateId of evidence.skippedGates) {
    if (!expected.has(gateId)) throw new Error(`task ${taskId} received undeclared skipped gate ${gateId}`);
  }
  for (const nodeId of evidence.skippedTasks) {
    if (!expected.has(nodeId)) throw new Error(`task ${taskId} received undeclared skipped task ${nodeId}`);
  }
  for (const nodeId of expectedDependencies) {
    if (!actual.has(nodeId)) {
      throw new Error(`task ${taskId} declared dependency ${nodeId} has no upstream provenance`);
    }
  }
}

function readTask(input: TaskProvenanceCollectorInput) {
  const execution = TaskExecutionIdentitySchema.parse(input.execution);
  const nodes = descriptorRuntimeNodes(input.descriptor);
  if (input.descriptor.id !== execution.workflowId) {
    throw new Error(
      `task ${execution.taskId} execution workflow ${execution.workflowId} does not match descriptor ${input.descriptor.id}`,
    );
  }
  const node = nodes.find(({ id }) => id === execution.nodeId);
  if (node === undefined) {
    throw new Error(`workflow ${execution.workflowId} has no execution node ${execution.nodeId}`);
  }
  if (node.kind !== "task") {
    const detail = node.kind === "transaction"
      ? "transaction prepare/commit roles require a role-specific non-read collector"
      : `node kind ${node.kind} does not execute a task`;
    throw new Error(`workflow ${execution.workflowId} node ${execution.nodeId} cannot use read provenance: ${detail}`);
  }
  if (node.uses.id !== execution.taskId) {
    throw new Error(
      `workflow ${execution.workflowId} node ${execution.nodeId} uses task ${node.uses.id}, not ${execution.taskId}`,
    );
  }
  const evidence = TaskUpstreamCheckpointEvidenceSchema.parse(input.upstreamEvidence);
  const required = node.dependsOn.filter(id => !orderOnlyOmission(input.descriptor.stepOmissions, input.stepOmissions, node.id, id));
  validateCheckpointSet(execution.taskId, required, evidence);
  return { input, execution, nodes, node, evidence };
}

type Task = ReturnType<typeof readTask>;

function conditions({ nodes, evidence, execution }: Task) {
  const conditionEvidence = evidence.conditionEvidence;
  const directIds = new Set([...evidence.checkpoints.map(row => String(row.nodeId)), ...evidence.gateResults.map(row => String(row.nodeId)), ...evidence.skippedTasks.map(String), ...evidence.skippedGates.map(String), ...(evidence.children ?? []).map(row => String(row.evidence.nodeId))]);
  const conditionIds = [...conditionEvidence.checkpoints.map(row => String(row.nodeId)), ...conditionEvidence.gateResults.map(row => String(row.nodeId)), ...conditionEvidence.skippedTasks.map(String), ...conditionEvidence.skippedGates.map(String)];
  if (new Set(conditionIds).size !== conditionIds.length || conditionIds.some(id => directIds.has(id))) throw new Error("duplicate or overlapping condition evidence");
  const allCheckpoints = [...evidence.checkpoints, ...conditionEvidence.checkpoints];
  const allGates = [...evidence.gateResults, ...conditionEvidence.gateResults];
  const skippedIds = new Set([...evidence.skippedTasks, ...evidence.skippedGates, ...conditionEvidence.skippedTasks, ...conditionEvidence.skippedGates].map(String));
  for (const id of [...evidence.skippedTasks, ...conditionEvidence.skippedTasks]) {
    if (nodes.find(node => String(node.id) === String(id))?.kind !== "task") throw new Error(`invalid skipped task ${id}`);
  }
  for (const id of [...evidence.skippedGates, ...conditionEvidence.skippedGates]) {
    const gate = nodes.find(node => String(node.id) === String(id));
    if (gate?.kind !== "gate" || gate.resolvedBy !== "operator") throw new Error(`invalid skipped gate ${id}`);
  }
  const required = new Set<string>();
  const conditionSources = new Set<string>();
  const visited = new Set<string>();
  const requireCondition = (id: string): void => {
    if (visited.has(id)) return;
    visited.add(id);
    const skipped = nodes.find(node => String(node.id) === id);
    if ((skipped?.kind !== "task" && !(skipped?.kind === "gate" && skipped.resolvedBy === "operator")) || skipped.when === undefined) throw new Error(`task ${execution.taskId} cannot skip unconditional ${skipped?.kind === "gate" ? "gate" : "task"} ${id}`);
    const dependency = nodeConditionDependency(skipped.when);
    if (dependency === undefined) return;
    conditionSources.add(dependency);
    if (!directIds.has(dependency)) required.add(dependency);
    if (skippedIds.has(dependency)) requireCondition(dependency);
  };
  for (const id of [...evidence.skippedTasks, ...evidence.skippedGates]) requireCondition(String(id));
  if (required.size !== conditionIds.length || conditionIds.some(id => !required.has(id))) throw new Error("condition evidence differs from descriptor-required closure");
  return { visited, skippedIds, conditionSources, allCheckpoints, allGates };
}

type Conditions = ReturnType<typeof conditions>;

function checkpointOutputs({ input, nodes, execution }: Task, { allCheckpoints, conditionSources }: Conditions) {
  const outputs: Record<string, JsonValue> = {};
  for (const checkpoint of allCheckpoints) {
    if (!conditionSources.has(String(checkpoint.nodeId))) {
      outputs[String(checkpoint.nodeId)] = JsonValueSchema.parse(checkpoint.output.value);
      continue;
    }
    const producer = nodes.find(node => node.id === checkpoint.nodeId);
    if (producer?.kind !== "task" || checkpoint.contractFingerprint !== input.descriptor.contractFingerprint || checkpoint.descriptorVersion !== input.descriptor.version
      || (input.schemaReader?.({ kind: "task-output", id: checkpointRecordKey(checkpoint) }, checkpoint, checkpoint.output.schemaHash, deriveSchemaHash(producer.uses.output, "output")) ?? checkpoint.output.schemaHash) !== deriveSchemaHash(producer.uses.output, "output")) throw new Error(`invalid condition checkpoint ${checkpoint.nodeId}`);
    validateCheckpointFacts(execution.workflowId, checkpoint);
    outputs[String(checkpoint.nodeId)] = JsonValueSchema.parse(producer.uses.output.parse(checkpoint.output.value));
  }
  return outputs;
}

function gateOutputs({ input, nodes, execution }: Task, { allGates }: Conditions, outputs: Record<string, JsonValue>) {
  for (const gate of allGates) {
    const producer = nodes.find(node => String(node.id) === String(gate.nodeId));
    if (producer?.kind !== "gate" || String(gate.gateId) !== String(producer.id) || (gate.runId !== execution.runId && !input.continuation?.permitsGate(gate)) || (input.schemaReader?.({ kind: "gate-result", id: canonicalJsonStringify([gate.runId, gate.gateId]) }, gate, gate.result.schemaHash, deriveSchemaHash(producer.result, "output")) ?? gate.result.schemaHash) !== deriveSchemaHash(producer.result, "output")) throw new Error(`invalid condition gate ${gate.gateId}`);
    outputs[String(gate.nodeId)] = JsonValueSchema.parse(producer.result.parse(gate.result.value));
  }
}

function validateSkips({ input, nodes, execution }: Task, { visited, skippedIds }: Conditions, outputs: Record<string, JsonValue>) {
  for (const id of visited) {
    const skipped = nodes.find(node => String(node.id) === id);
    if ((skipped?.kind !== "task" && !(skipped?.kind === "gate" && skipped.resolvedBy === "operator")) || skipped.when === undefined) throw new Error(`invalid skipped node ${id}`);
    if (input.canonicalInput === undefined) throw new Error(`skipped node ${id} requires the validated canonical input`);
    const dependency = nodeConditionDependency(skipped.when);
    if (dependency !== undefined && outputs[dependency] === undefined && !skippedIds.has(dependency)) throw new Error(`skipped node ${id} has no condition dependency evidence for ${dependency}`);
    if (evaluateNodeCondition(skipped.when, { input: input.canonicalInput, outputs, ...(input.references === undefined ? {} : { references: input.references }) })) throw new Error(`task ${execution.taskId} cannot skip required ${skipped.kind === "gate" ? "gate" : "task"} ${id}`);
  }
}

function childRecords({ input, nodes, execution }: Task, child: Child) {
  const declared = nodes.find((candidate) => candidate.id === child.evidence.nodeId);
  if (declared?.kind !== "child-run" || (child.evidence.parentRunId !== execution.runId && !input.continuation?.permitsDelegation(child.evidence)) || child.evidence.edgeId !== declared.edgeId
    || child.evidence.manifest.cardinality !== declared.cardinality || !admittedJoinMatches(declared, child.evidence.manifest)
    || child.evidence.children.some(member => member.run.envelope.workflow !== declared.target.id)) throw new Error("task-child-upstream-identity-mismatch");
  delegationEvidenceOutput(child.evidence, declared.target.result, input.schemaReader);
  const records = new Map(child.results.map(result => [result.runId, result]));
  if (records.size !== child.results.length || child.evidence.children.some(member => canonicalJsonStringify(records.get(member.result.runId)) !== canonicalJsonStringify(member.result))
    || new Set(child.checkpoints.map(checkpoint => canonicalJsonStringify(checkpoint))).size !== child.checkpoints.length) throw new Error("task-child-upstream-result-mismatch");
  return records;
}

function childCheckpoint(child: Child, dependency: Extract<Dependency, { state: "resolved" }>) {
  const checkpoint = child.checkpoints.find((checkpoint) => checkpoint.runId === dependency.checkpoint.runId && checkpoint.nodeId === dependency.nodeId
    && checkpoint.attempt === dependency.checkpoint.attempt && checkpoint.claimGeneration === dependency.checkpoint.claimGeneration);
  if (checkpoint === undefined || checkpoint.contractFingerprint !== dependency.contractFingerprint
    || deriveCheckpointOutputDigest(checkpoint.output) !== dependency.outputDigest || deriveCheckpointProvenanceDigest(checkpoint.provenance) !== dependency.provenanceDigest) throw new Error("task-child-upstream-checkpoint-mismatch");
  return checkpoint;
}

type Descendant = Extract<Dependency, { state: "child-resolved" }>["child"]
  | Extract<Dependency, { state: "delegation-resolved" }>["members"][number];

function descendant(records: ReturnType<typeof childRecords>, member: Descendant) {
  const nested = records.get(member.runId);
  if (nested === undefined || nested.resultDigest !== member.resultDigest || nested.dependencyDigest !== member.dependencyDigest
    || nested.contractFingerprint !== member.contractFingerprint || nested.resultSchemaHash !== member.resultSchemaHash) throw new Error("task-child-upstream-descendant-mismatch");
  return nested.runId;
}

function childProvenance(task: Task, child: Child) {
  const records = childRecords(task, child);
  const expectedCheckpoints = new Set<string>();
  const facts: FactProvenance[] = [];
  const visited = new Set<RunId>();
  const visit = (runId: RunId, depth = 0): void => {
    if (depth > 16 || visited.has(runId)) throw new Error("task-child-upstream-cycle");
    visited.add(runId);
    const result = records.get(runId);
    if (result === undefined) throw new Error("task-child-upstream-result-unavailable");
    for (const dependency of result.dependencies) {
      if (dependency.state === "resolved") {
        const checkpoint = childCheckpoint(child, dependency);
        expectedCheckpoints.add(canonicalJsonStringify(checkpoint));
        facts.push(...validateCheckpointFacts(checkpoint.workflowId, checkpoint));
      } else if (dependency.state === "child-resolved") {
        visit(descendant(records, dependency.child), depth + 1);
      } else if (dependency.state === "delegation-resolved") {
        for (const member of dependency.members) visit(descendant(records, member), depth + 1);
      } else if (dependency.state === "asserted") facts.push(FactProvenanceSchema.parse({ path: "assertion", source: "operator", observedAt: dependency.assertedAt, originalObservedAt: dependency.assertedAt }));
    }
  };
  for (const member of child.evidence.children) visit(member.result.runId);
  if (visited.size !== records.size || child.checkpoints.some((checkpoint) => !expectedCheckpoints.has(canonicalJsonStringify(checkpoint)))) throw new Error("task-child-upstream-extra-evidence");
  return facts;
}

export function readTaskEvidence(input: TaskProvenanceCollectorInput) {
  const task = readTask(input);
  const { execution, node, evidence } = task;
  const required = conditions(task);
  const outputs = checkpointOutputs(task, required);
  gateOutputs(task, required, outputs);
  validateSkips(task, required, outputs);
  const childFacts = (evidence.children ?? []).flatMap(child => childProvenance(task, child));
  const upstream = Object.freeze([
    ...childFacts,
    ...evidence.checkpoints.flatMap((checkpoint) =>
      validateCheckpointFacts(execution.workflowId, checkpoint)),

    ...evidence.gateResults.map((gate) => FactProvenanceSchema.parse({
      path: "gateResult",
      source: "source" in gate ? "live" : "operator",
      observedAt: gate.resolvedAt,
      originalObservedAt: gate.resolvedAt,
    })),
  ]);
  return { execution, node, evidence, upstream };
}

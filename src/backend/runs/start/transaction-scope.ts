import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { checkpointRecordKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { AuthenticatedRunContinuation } from "../../storage/sqlite/run-continuation-delegation.js";
import { delegationEvidenceOutput } from "../../../models/run/result.js";
import { readRunCheckpoint, readContinuationGate } from "../../storage/sqlite/run-continuation.js";
import { evaluateNodeCondition } from "../../../models/workflow/node-condition.js";
import { orderOnlyOmission } from "../../../models/workflow/step-omission.js";
import { runWorkbookReferenceTypeIds } from "../../../models/dashboard/workbooks.js";
import { RerunRefusedError } from "./rerun-source.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { descriptorRuntimeNodes, AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { projectTransactionOutcome } from "../../../models/workflow/graph.js";
import { canonicalJsonStringify, JsonValueSchema, type JsonValue } from "../../../rules/validation/canonical-json.js";

type Nodes = ReturnType<typeof descriptorRuntimeNodes>;
type Context = { repositories: AuthorityRepositories; descriptor: AnyWorkflowDescriptor; nodes: Nodes; schemaReader?: EvidenceSchemaReader };
type Source = { source: RunRecord; value: JsonValue; historical: boolean; reader?: string };
type Scope = {
  asserted: string[]; input: JsonValue; outputs: Record<string, JsonValue>; references: readonly string[];
  protectedInputBindings: ReturnType<typeof retainedRunProtectedBindings>;
};

export function assertedDependency(descriptor: AnyWorkflowDescriptor, source: RunRecord, checkpoint: RunCheckpointRecord) {
  const producer = descriptor.stepOmissions.find(spec => Object.hasOwn(spec.produces, checkpoint.nodeId)
    && source.envelope.stepOmissions?.some(entry => entry.workflow === undefined && entry.step === spec.step));
  if (checkpoint.assertion?.step !== producer?.step) throw new RerunRefusedError("invalid-value", "Transaction assertion does not match the original step selection.");
  return producer !== undefined;
}

function checkpointOutput(checkpoint: NonNullable<ReturnType<typeof readRunCheckpoint>>, node: Nodes[number] | undefined, schemaReader?: EvidenceSchemaReader) {
  const schema = node?.kind === "task" ? node.uses.output : node?.kind === "transaction" ? TransactionOutcomeSchema : undefined;
  if (schema === undefined || (schemaReader?.({ kind: "task-output", id: checkpointRecordKey(checkpoint) }, checkpoint,
    checkpoint.output.schemaHash, deriveSchemaHash(schema, "output")) ?? checkpoint.output.schemaHash)
    !== deriveSchemaHash(schema, "output") || !schema.safeParse(checkpoint.output.value).success) {
    throw new RerunRefusedError("schema-mismatch", "Saved transaction dependency is incompatible.");
  }
  return node?.kind === "transaction" ? JsonValueSchema.parse(projectTransactionOutcome(node.commit.uses, checkpoint.output.value, "Transaction continuation", { checkpoint, schemaReader })) : checkpoint.output.value;
}

function dependencySkipped(context: Context, origin: Source, node: Nodes[number] | undefined) {
  return (node?.kind === "task" || node?.kind === "gate" && node.resolvedBy === "operator")
    && node.when !== undefined
    && !evaluateNodeCondition(node.when, scopeFor(context, { ...origin, reader: undefined }, node.dependsOn));
}

function gateOutput(context: Context, origin: Source, dependency: string, node: Nodes[number] | undefined) {
  const { repositories, schemaReader } = context;
  const { source } = origin;
  const gate = readContinuationGate(repositories, source.envelope, dependency);
  if (gate === undefined && dependencySkipped(context, origin, node)) return undefined;
  if (gate === undefined || node?.kind !== "gate" || (schemaReader?.({ kind: "gate-result", id: canonicalJsonStringify([gate.runId,
    gate.gateId]) }, gate, gate.result.schemaHash, deriveSchemaHash(node.result, "output")) ?? gate.result.schemaHash)
    !== deriveSchemaHash(node.result, "output") || !node.result.safeParse(gate.result.value).success) {
    throw new RerunRefusedError("invalid-value", "Saved transaction dependency is unavailable.");
  }
  return gate.result.value;
}

export function scopeFor(context: Context, origin: Source, dependsOn: readonly string[]): Scope {
  const { repositories, descriptor, nodes, schemaReader } = context;
  const { source, value, historical, reader } = origin;
  const outputs: Record<string, JsonValue> = {};
  const asserted: string[] = [];
  for (const dependency of dependsOn) {
    const own = repositories.runCheckpoints.listByAttempt(source.envelope.workflow, source.envelope.itemId, dependency, source.envelope.attempt)
      .filter(row => row.runId === source.envelope.runId).at(-1);
    const checkpoint = own ?? (source.envelope.continuation === undefined ? undefined : readRunCheckpoint(repositories, source.envelope, dependency, true));
    const node = nodes.find(candidate => candidate.id === dependency);
    if (checkpoint !== undefined) {
      if (assertedDependency(descriptor, source, checkpoint)) asserted.push(dependency);
      outputs[dependency] = checkpointOutput(checkpoint, node, schemaReader);
      continue;
    }
    if (reader !== undefined && orderOnlyOmission(descriptor.stepOmissions, source.envelope.stepOmissions, reader, dependency)) continue;
    if (node?.kind === "child-run") {
      const child = AuthenticatedRunContinuation.authenticate(repositories, source.envelope).dependency(dependency, String(node.edgeId), historical);
      if (child === undefined) throw new RerunRefusedError("invalid-value", "Saved transaction child dependency is unavailable.");
      outputs[dependency] = JsonValueSchema.parse(delegationEvidenceOutput(child, node.target.result, schemaReader));
      continue;
    }
    const output = gateOutput(context, origin, dependency, node);
    if (output !== undefined) outputs[dependency] = output;
  }
  return { input: value, outputs, asserted, references: runWorkbookReferenceTypeIds(source.input.workbookReferences), protectedInputBindings: retainedRunProtectedBindings(source) };
}

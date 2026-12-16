import { readRunCheckpoint, continuationEvidenceDigest } from "../../storage/sqlite/run-continuation.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { delegationDependencyRecord, delegationEvidenceOutput } from "../../../models/run/result.js";
import { type RunRecord } from "../../../models/run/record.js";
import { projectTransactionOutcome, type RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { DelegationInvocationRequestSchema } from "../../storage/sqlite/delegation-contracts.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import type { ChildRunContext } from "../../runtime/execution/run-execution-contract.js";
import { CheckpointExpectationSchema, loadCheckpoint, resolveFreshnessBound, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { TransactionOutcomeSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { deriveGateResultCheckpointFingerprint } from "../../../models/workflow/gates.js";
import type { AdmissionContext } from "./delegation-admission.js";
import { authenticateObservationOrigins } from "./delegation-observations.js";

type Dependency = { nodeId: ChildRunContext["node"]["dependsOn"][number]; value: unknown };
type Source<K extends RuntimeFlowNode["kind"]> = Extract<RuntimeFlowNode, { kind: K }>;
type Scope = AdmissionContext & { parent: RunRecord; descriptor: AnyWorkflowDescriptor; context: ChildRunContext };

function childApproval({ repositories, parent, schemaReader }: Scope, source: Source<"child-run">, { nodeId, value }: Dependency) {
  const evidence = repositories.dependencies.evidence(parent.envelope.runId, nodeId);
  if (evidence.edgeId !== source.edgeId || evidence.manifest.cardinality !== source.cardinality
    || evidence.manifest.join !== source.join || canonicalJsonStringify(evidence.manifest.policy) !== canonicalJsonStringify(source.policy)
    || (schemaReader?.({ kind: "delegation-input", id: evidence.manifest.manifestId }, evidence.manifest, evidence.manifest.inputSchemaHash, deriveSchemaHash(source.target.input, "input")) ?? evidence.manifest.inputSchemaHash) !== deriveSchemaHash(source.target.input, "input")
    || (schemaReader?.({ kind: "delegation-result", id: evidence.manifest.manifestId }, evidence.manifest, evidence.manifest.resultSchemaHash, deriveSchemaHash(source.target.result, "output")) ?? evidence.manifest.resultSchemaHash) !== deriveSchemaHash(source.target.result, "output")
    || canonicalJsonStringify(delegationEvidenceOutput(evidence, source.target.result, schemaReader)) !== canonicalJsonStringify(value)) throw new Error("delegation-scope-outcome-mismatch");
  return childReceipt(repositories, source, nodeId, evidence);
}

function childReceipt(repositories: AuthorityRepositories, source: Source<"child-run">, nodeId: Dependency["nodeId"],
  evidence: ReturnType<AuthorityRepositories["dependencies"]["evidence"]>) {
  const sourceCommand = repositories.lifecycleJournal.getCommand(evidence.invocationCommandId);
  if (sourceCommand === undefined || !("kind" in sourceCommand) || sourceCommand.kind !== "run-lifecycle"
    || DelegationInvocationRequestSchema.parse(sourceCommand.request).target.workflowId !== source.target.id) throw new Error("delegation-scope-outcome-mismatch");
  if (evidence.children.some(child => child.result.result.protectedBindings?.length)) throw new Error("delegation-protected-output-mapping-unavailable");
  return { nodeId, delegation: delegationDependencyRecord(evidence) };
}

function gateApproval(scope: Scope, source: Source<"gate">, { nodeId, value }: Dependency) {
  const { repositories, parent, schemaReader } = scope;
  const gate = repositories.gateResults.get(`${parent.envelope.runId}:${nodeId}`);
  if (gate === undefined || value === undefined || gate.runId !== parent.envelope.runId || gate.nodeId !== nodeId || String(gate.gateId) !== String(nodeId)
    || (schemaReader?.({ kind: "gate-result", id: canonicalJsonStringify([gate.runId, gate.gateId]) }, gate, gate.result.schemaHash, deriveSchemaHash(source.result, "output")) ?? gate.result.schemaHash) !== deriveSchemaHash(source.result, "output")
    || gate.checkpointFingerprint !== deriveGateResultCheckpointFingerprint(gate.result)
    || canonicalJsonStringify(source.result.parse(gate.result.value)) !== canonicalJsonStringify(value)) throw new Error("delegation-approval-mismatch");
  if ("source" in gate) {
    if (source.resolvedBy === "operator" || gate.source.attempt !== parent.envelope.attempt) throw new Error("delegation-approval-source-mismatch");
  } else scope.verifyGate(parent, source, nodeId, gate);
  return { nodeId, gate };
}

function taskApproval({ repositories, parent, descriptor, dependencies }: Scope, source: Source<"task">,
  nodeId: Dependency["nodeId"], checkpoint: RunCheckpointRecord) {
  const continued = parent.envelope.continuation?.checkpoints.some(reference => reference.nodeId === nodeId
    && reference.nodeId === checkpoint.nodeId && reference.runId === checkpoint.runId
    && reference.attempt === checkpoint.attempt && reference.claimGeneration === checkpoint.claimGeneration
    && reference.digest === continuationEvidenceDigest(checkpoint)) === true;
  if (checkpoint.assertion !== undefined
    || checkpoint.runId !== parent.envelope.runId && source.replay !== "checkpoint" && !continued) throw new Error("delegation-scope-checkpoint-mismatch");
  const producer = repositories.runs.get(checkpoint.runId);
  if (producer === undefined || producer.envelope.workflow !== parent.envelope.workflow || producer.envelope.itemId !== parent.envelope.itemId
    || producer.envelope.attempt !== checkpoint.attempt || producer.envelope.contractFingerprint !== descriptor.contractFingerprint) throw new Error("delegation-scope-checkpoint-mismatch");
  const loaded = loadCheckpoint(checkpoint, CheckpointExpectationSchema.parse({ descriptorVersion: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
    implFingerprint: taskImplFingerprint(source.uses), outputSchemaHash: deriveSchemaHash(source.uses.output, "output") }), source.uses.output);
  if (!loaded.found || checkpoint.provenance.some(fact => {
    const observedAt = fact.source === "derived" ? fact.originalObservedAt : fact.observedAt;
    const age = dependencies.clock.nowMs() - Date.parse(observedAt);
    return age < 0 || age > resolveFreshnessBound(source.uses.freshness, fact.path).maxAgeMs;
  })) throw new Error("delegation-scope-checkpoint-mismatch");
}

function checkpointApproval(scope: Scope, source: Source<"task" | "transaction">, { nodeId, value }: Dependency) {
  const { repositories, parent, descriptor, schemaReader } = scope;
  const checkpoint = readRunCheckpoint(repositories, parent.envelope, nodeId, true);
  if (checkpoint === undefined || checkpoint.descriptorVersion !== descriptor.version || checkpoint.contractFingerprint !== descriptor.contractFingerprint
    || checkpoint.workflowId !== parent.envelope.workflow || checkpoint.itemId !== parent.envelope.itemId || checkpoint.attempt > parent.envelope.attempt
    || value === undefined || checkpoint.runId === parent.envelope.runId && checkpoint.claimGeneration > parent.claimGeneration
    || canonicalJsonStringify(source.kind === "transaction" ? projectTransactionOutcome(source.commit.uses, checkpoint.output.value, "delegation prerequisite", { checkpoint, schemaReader }) : checkpoint.output.value) !== canonicalJsonStringify(value)) throw new Error("delegation-scope-checkpoint-mismatch");
  if (source.kind === "task") taskApproval(scope, source, nodeId, checkpoint);
  else verifyTransaction(source, checkpoint, parent);
  authenticateObservationOrigins(repositories, descriptor, checkpoint, schemaReader);
  return { nodeId, checkpoint };
}

function verifyTransaction(source: Source<"transaction">, checkpoint: RunCheckpointRecord, parent: RunRecord) {
  if (checkpoint.runId !== parent.envelope.runId || checkpoint.attempt !== parent.envelope.attempt
    || checkpoint.output.schemaHash !== deriveSchemaHash(TransactionOutcomeSchema, "output")
    || checkpoint.implFingerprint !== taskImplFingerprint(source.commit.uses)
    || !TransactionOutcomeSchema.safeParse(checkpoint.output.value).success) throw new Error("delegation-scope-checkpoint-mismatch");
}

export function delegationApprovals(scope: Scope) {
  const { context, descriptor } = scope;
  const approvals = context.node.dependsOn.map(nodeId => {
    const value = context.scope.outputs[nodeId];
    const source = descriptorRuntimeNodes(descriptor).find(node => node.id === nodeId);
    if (source === undefined) throw new Error("delegation-scope-node-unavailable");
    if (source.kind === "child-run") return childApproval(scope, source, { nodeId, value });
    if (source.kind === "gate") return gateApproval(scope, source, { nodeId, value });
    if (source.kind === "task" || source.kind === "transaction") return checkpointApproval(scope, source, { nodeId, value });
    throw new Error("delegation-scope-source-unavailable");
  });
  if (Object.keys(context.scope.outputs).some(key => !context.node.dependsOn.some(nodeId => nodeId === key))) throw new Error("delegation-scope-extra-output");
  return approvals;
}

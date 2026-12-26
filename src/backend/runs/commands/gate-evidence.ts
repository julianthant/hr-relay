import { runWorkbookReferenceTypeIds } from "../../../models/dashboard/workbooks.js";
import { timelineCheckpointReference } from "../../../models/events/timeline.js";
import type { RunRecord } from "../../../models/run/record.js";
import { findGateDecision } from "../../../models/trust/gate-decisions.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { checkpointLookupKey, resolveFreshnessBound, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify, type JsonValue, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { type AnyWorkflowDescriptor, descriptorRuntimeNodes } from "../../../workflow-kit/workflow.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { readRunCheckpoint } from "../../storage/sqlite/run-continuation.js";
import { lifecycleCommandId } from "../lifecycle/run-record-service.js";
import { reject } from "./command-refusal.js";

type GateRequest = Extract<CommandRequest, { family: "gate" }>;
type GateNode = Extract<ReturnType<typeof descriptorRuntimeNodes>[number], { kind: "gate" }>;

type EvidenceContext = {
  repositories: AuthorityRepositories;
  request: GateRequest;
  descriptor: AnyWorkflowDescriptor;
  run: RunRecord;
  gate: GateNode;
};

function checkEvent({ run, repositories, descriptor, request, gate }: EvidenceContext, nodeId: string, checkpoint: RunCheckpointRecord) {
  const isCurrentExecution = checkpoint.runId === run.envelope.runId
    && checkpoint.attempt === run.envelope.attempt
    && Number(checkpoint.claimGeneration) === Number(run.claimGeneration);
  const expectedEventId = isCurrentExecution
    ? deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(checkpoint))
    : lifecycleCommandId("timeline-checkpoint-replayed", {
      runId: run.envelope.runId,
      nodeId,
      claimGeneration: run.claimGeneration,
    });
  const checkpointEvent = repositories.timelineEvents.get(expectedEventId);
  const expectedReference = timelineCheckpointReference(checkpoint);
  const eventMatches = checkpointEvent?.payload.kind === (isCurrentExecution ? "checkpoint-recorded" : "checkpoint-replayed")
    && checkpointEvent.payload.checkpoint !== undefined
    && canonicalJsonStringify(checkpointEvent.payload.checkpoint) === canonicalJsonStringify(expectedReference)
    && checkpointEvent.payload.workflow === descriptor.id
    && checkpointEvent.payload.runId === run.envelope.runId
    && checkpointEvent.payload.attempt === run.envelope.attempt
    && Number(checkpointEvent.payload.claimGeneration) === Number(run.claimGeneration);
  if (!eventMatches) {
    reject(request, "invalid-state", `gate ${gate.id} dependency checkpoint ${nodeId} is not linked to this run execution`);
  }
}

function taskOutput(context: EvidenceContext, nodeId: string, node: Extract<ReturnType<typeof descriptorRuntimeNodes>[number], { kind: "task" }>) {
  const { run, repositories, descriptor, request, gate } = context;
  const checkpoint = readRunCheckpoint(repositories, run.envelope, String(node.id), true);
  if (checkpoint === undefined) {
    reject(request, "invalid-state", `gate ${gate.id} cannot be resolved because dependency checkpoint ${node.id} is absent`);
  }
  const expectedSchemaHash = deriveSchemaHash(node.uses.output, "output");
  if (checkpoint.workflowId !== descriptor.id || checkpoint.itemId !== run.envelope.itemId
    || checkpoint.nodeId !== nodeId || checkpoint.attempt > run.envelope.attempt
    || checkpoint.descriptorVersion !== descriptor.version
    || checkpoint.contractFingerprint !== descriptor.contractFingerprint
    || checkpoint.implFingerprint !== taskImplFingerprint(node.uses)
    || checkpoint.output.schemaHash !== expectedSchemaHash) {
    reject(request, "schema-mismatch", `gate ${gate.id} dependency checkpoint ${nodeId} is not compatible with this run's descriptor`);
  }
  const parsedOutput = node.uses.output.safeParse(checkpoint.output.value);
  if (!parsedOutput.success) {
    reject(request, "schema-mismatch", `gate ${gate.id} dependency checkpoint ${nodeId} no longer parses through its task schema`);
  }
  checkEvent(context, nodeId, checkpoint);
  return { checkpoint, parsedOutput };
}

export function gateEvidenceScope(context: EvidenceContext) {
  const { descriptor, run, gate } = context;
  const input = JsonValueSchema.parse(descriptor.canonicalInput.parse(run.input.parsed.value));
  const nodes = descriptorRuntimeNodes(descriptor);
  const nodesById = new Map(nodes.map((node) => [String(node.id), node]));
  const outputs: Record<string, JsonValue> = {};
  const checkpoints = new Map<string, Readonly<{ node: Extract<typeof nodes[number], { kind: "task" }>; record: RunCheckpointRecord }>>();
  const visiting = new Set<string>();
  const state = { input, nodesById, outputs, checkpoints, visiting };
  for (const dependency of gate.dependsOn) buildOutput(context, state, String(dependency));
  return { input, outputs, checkpoints, references: runWorkbookReferenceTypeIds(run.input.workbookReferences) };
}

type RuntimeNode = ReturnType<typeof descriptorRuntimeNodes>[number];
type EvidenceScope = ReturnType<typeof gateEvidenceScope>;

function gateOutput({ repositories, request, run, gate }: EvidenceContext, nodeId: string, node: GateNode) {
  const result = repositories.gateResults.get(`${run.envelope.runId}:${String(node.id)}`);
  if (result === undefined) {
    reject(request, "invalid-state", `gate ${gate.id} cannot be resolved because dependency gate result ${node.id} is absent`);
  }
  const expectedSchemaHash = deriveSchemaHash(node.result, "output");
  if (result.runId !== run.envelope.runId || result.gateId !== nodeId
    || result.result.schemaHash !== expectedSchemaHash) {
    reject(request, "schema-mismatch", `gate ${gate.id} dependency gate result ${node.id} is not bound to this run and descriptor`);
  }
  return JsonValueSchema.parse(node.result.parse(result.result.value));
}

function buildOutput(context: EvidenceContext, state: Pick<EvidenceScope, "input" | "outputs" | "checkpoints"> & {
  visiting: Set<string>; nodesById: Map<string, RuntimeNode>;
}, nodeId: string): JsonValue {
  const { request, gate } = context;
  const { input, nodesById, outputs, checkpoints, visiting } = state;
  const ready = outputs[nodeId];
  if (ready !== undefined) return ready;
  const node = nodesById.get(nodeId);
  if (node === undefined) {
    reject(request, "invalid-state", `gate ${gate.id} depends on undeclared node ${nodeId}`);
  }
  if (visiting.has(nodeId)) throw new Error(`workflow graph contains a dependency cycle at ${nodeId}`);
  visiting.add(nodeId);
  const dependencyOutputs: Record<string, JsonValue> = {};
  if (node.kind === "task") {
    const { checkpoint, parsedOutput } = taskOutput(context, nodeId, node);
    checkpoints.set(nodeId, { node, record: checkpoint });
    outputs[nodeId] = JsonValueSchema.parse(parsedOutput.data);
  } else if (node.kind === "gate") {
    outputs[nodeId] = gateOutput(context, nodeId, node);
  } else if (node.kind === "branch") {
    for (const dependency of node.dependsOn) buildOutput(context, state, String(dependency));
    for (const dependency of node.dependsOn) {
      const output = outputs[String(dependency)];
      if (output !== undefined) dependencyOutputs[String(dependency)] = output;
    }
    const scope = { input, outputs: dependencyOutputs };
    const selected = node.choose(scope);
    if (typeof selected !== "string" || !Object.prototype.hasOwnProperty.call(node.cases, selected)) {
      reject(request, "invalid-state", `gate ${gate.id} dependency branch ${nodeId} selected an undeclared case`);
    }
    outputs[nodeId] = JsonValueSchema.parse({ selected });
  } else {
    reject(request, "invalid-state", `gate ${gate.id} dependency ${node.kind} node ${nodeId} has no checkpoint-backed decision evidence`);
  }
  visiting.delete(nodeId);
  return outputs[nodeId]!;
}

function valueAtPath(value: unknown, path: string): unknown {
  let current = value;
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object" || Array.isArray(current)
      || !Object.prototype.hasOwnProperty.call(current, segment)) return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function workbookEvidence(policy: NonNullable<ReturnType<typeof findGateDecision>>["resolution"], scope: EvidenceScope) {
  const boundInput = policy.source === "workbook-reference" && "boundInputPath" in policy
    && valueAtPath(scope.input, policy.inputCondition.path) === policy.inputCondition.equals
    ? valueAtPath(scope.input, policy.boundInputPath) : undefined;
  const checkpoint = policy.source === "workbook-reference" && "boundNodeId" in policy
    ? scope.checkpoints.get(policy.boundNodeId)?.record : undefined;
  const boundOutput = checkpoint !== undefined && policy.source === "workbook-reference" && "boundOutputPath" in policy
    ? valueAtPath(checkpoint.output.value, policy.boundOutputPath) : undefined;
  return policy.source === "workbook-reference" && "boundNodeId" in policy ? boundOutput : boundInput;
}

function verifyReviewedRows(request: GateRequest, scope: EvidenceScope, policy: NonNullable<ReturnType<typeof findGateDecision>>["resolution"]) {
  if (policy.source !== "operator" || policy.reviewedRows === undefined) return;
  const { nodeId, rowsPath, idPath, answerPath } = policy.reviewedRows;
  const rows = valueAtPath(scope.checkpoints.get(nodeId)?.record.output.value, rowsPath);
  const answer = valueAtPath(request.payload.result.value, answerPath);
  const ids = answer === undefined ? [] : answer;
  if (!Array.isArray(rows) || !Array.isArray(ids) || ids.length !== rows.length || new Set(ids).size !== ids.length
    || rows.some((row, index) => typeof ids[index] !== "string" || valueAtPath(row, idPath) !== ids[index])) {
    reject(request, "invalid-state", "The answer must include exactly the rows shown in this review, in order.");
  }
}

export function verifyGateEvidenceCurrent({ request, descriptor, gate, run }: EvidenceContext, scope: EvidenceScope, now: string) {
  const declaration = findGateDecision(descriptor.id, request.target.gateId);
  if (declaration !== undefined) verifyReviewedRows(request, scope, declaration.resolution);
  if (declaration?.boundEvidencePath !== undefined) {
    const submitted = valueAtPath(request.payload.result.value, declaration.boundEvidencePath);
    const policy = declaration.resolution;
    const bound = workbookEvidence(policy, scope);
    const currentEvidence = policy.source === "workbook-reference"
      ? (bound === undefined ? [] : [{ nodeId: gate.id, value: bound }])
      : gate.dependsOn.flatMap((nodeId) => {
      const checkpoint = scope.checkpoints.get(String(nodeId))?.record;
      const value = checkpoint === undefined ? undefined : valueAtPath(checkpoint.output.value, declaration.boundEvidencePath!);
      return value === undefined ? [] : [{ nodeId: String(nodeId), value }];
    });
    const retained = currentEvidence[0]?.value;
    const capturedDigests = new Set((run.input.workbookReferences ?? []).map(bound => sha256Hex(canonicalJsonStringify(bound))));
    const sameRetainedSource = retained === submitted
      || (typeof submitted === "string" && typeof retained === "string" && capturedDigests.has(submitted) && capturedDigests.has(retained));
    if (currentEvidence.length !== 1 || !sameRetainedSource) {
      reject(
        request,
        "invalid-state",
        `gate ${request.target.gateId} evidence changed or is unavailable; refresh the packet before deciding`,
      );
    }
  }
  checkFreshness(request, gate, scope, now);
}

function checkFreshness(request: GateRequest, gate: GateNode, scope: EvidenceScope, now: string) {
  const instant = Date.parse(now);
  for (const nodeId of gate.dependsOn) {
    const checkpoint = scope.checkpoints.get(String(nodeId));
    if (checkpoint === undefined) continue;
    const { node, record } = checkpoint;
    if (node.replay === "always-rerun") continue;
    for (const fact of record.provenance) {
      const bound = resolveFreshnessBound(node.uses.freshness, fact.path).maxAgeMs;
      if (!Number.isFinite(bound)) continue;
      const observedAt = fact.source === "derived" ? fact.originalObservedAt : fact.observedAt;
      if (instant - Date.parse(observedAt) > bound) {
        reject(
          request,
          "invalid-state",
          `gate ${request.target.gateId} evidence from checkpoint ${nodeId} expired at `
          + `${observedAt} under its declared ${String(bound)}ms freshness limit`,
        );
      }
    }
  }
}

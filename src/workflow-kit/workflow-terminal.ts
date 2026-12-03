import { z } from "zod";
import type { RunContinuation } from "../models/run/continuation.js";
import {
  RunResultRecordSchema,
  TerminalDependencyEvidenceSchema,
  deriveCheckpointOutputDigest,
  deriveCheckpointProvenanceDigest,
  readRunPreviewResult,
  resolveDelegationEvidenceOutput,
  terminalDelegationDependencyRecord,
  terminalGateDependencyRecord,
  type RunResultRecord,
  type TerminalDependencyEvidence,
  type TerminalDependencyRecord,
} from "../models/run/result.js";
import type { EvidenceSchemaReader } from "../models/storage/evidence-schema-admission.js";
import { deriveSchemaHash } from "../models/validation/schema-bound-value.js";
import { checkpointRecordKey } from "../models/workflow/checkpoint.js";
import type { RuntimeFlowNode } from "../models/workflow/graph.js";
import type { StepOmissionSpec } from "../models/workflow/step-omission.js";
import type { ProtectedInputBinding } from "../models/write-safety/protected-input.js";
import { delegationInvocationCommandId } from "../rules/commands/lifecycle-command-id.js";
import type { Fingerprint, NodeId } from "../rules/identity/ids.js";
import { canonicalJsonStringify } from "../rules/validation/canonical-json.js";
import { nodeByIdOrThrow, terminalEvidenceOf } from "./workflow-projections.js";

/** Factory-authenticated terminal-result data: the broad executor reads dependency metadata here, while exact typed derivation and its authorization seal stay inside the descriptor factory. */
export interface WorkflowTerminalResultExecution<Input = never, Outputs = never, Result = unknown> {
  readonly schema: z.ZodType;
  readonly schemaHash: Fingerprint;
  readonly dependsOn: readonly NodeId[];
  readonly dependencies: readonly Readonly<{
    nodeId: NodeId;
    notRunReason?: "condition-false" | "branch-not-selected";
    /** The node may be absent as `step-omitted` (its step is omittable and no producer rebuilds it). */
    omittable?: true;
    /** The node may arrive `asserted` (its step is omittable and a producer rebuilds it). */
    assertable?: true;
  }>[];
  readonly parseResult: (candidate: unknown) => unknown;
  readonly derive: (scope: Readonly<{ input: Input; outputs: Outputs }>) => Result;
  readonly build: (
    currentRun: WorkflowTerminalRun,
    evidence: unknown,
    clock: TerminalResultClock,
    schemaReader?: EvidenceSchemaReader,
  ) => Readonly<{ record: RunResultRecord; authorization: object }>;
  // A preview shares the seal and identity checks but not the derive.
  readonly buildPreview: (
    currentRun: WorkflowTerminalRun,
    preview: unknown,
    evidence: unknown,
    clock: TerminalResultClock,
    schemaReader?: EvidenceSchemaReader,
  ) => Readonly<{ record: RunResultRecord; authorization: object }>;
}

/** Structural executor view; core owns strict RunRecord parsing before this boundary. */
export interface WorkflowTerminalRun {
  readonly envelope: Readonly<{
    runId: string;
    itemId: string;
    workflow: string;
    attempt: number;
    descriptorVersion: number;
    contractFingerprint: string;
    configFingerprint: string;
    configSnapshotId: string;
    /** The one durable record of what the operator asked for. */
    dryRun: boolean;
    /** The steps this run omitted; an asserted dependency must name one of them. */
    stepOmissions?: readonly Readonly<{ step: string; workflow?: string | undefined }>[];
    continuation?: RunContinuation;
  }>;
  readonly input: Readonly<{
    parsed: Readonly<{ schemaHash: string; value: unknown; protectedBindings?: readonly ProtectedInputBinding[] }>;
  }>;
  readonly lifecycle: Readonly<{ state: string }>;
  readonly version: number;
}

export interface TerminalResultClock {
  now(): Date;
}

type TerminalDependencyContext = Readonly<{
  descriptor: Readonly<{ id: string; version: number; contractFingerprint: string }>;
  nodes: readonly RuntimeFlowNode[];
  dependencySchemaHashes: ReadonlyMap<NodeId, Fingerprint>;
  dependencySpecFor: (nodeIds: readonly NodeId[], purpose: string) => WorkflowTerminalResultExecution["dependencies"];
  omissionOfNode: ReadonlyMap<string, Readonly<{ step: string }>>;
  stepOmissions: readonly StepOmissionSpec[];
}>;

type TerminalDependencyRequest = Readonly<{
  currentRun: WorkflowTerminalRun;
  evidenceInput: unknown;
  expectedDependencies: WorkflowTerminalResultExecution["dependencies"];
  purpose: string;
  allowChildPreviews?: boolean;
  schemaReader?: EvidenceSchemaReader | undefined;
}>;

function indexTerminalEvidence({ evidenceInput, expectedDependencies, purpose }: TerminalDependencyRequest) {
  const expectedIds = expectedDependencies.map(({ nodeId }) => nodeId);
  const evidence = z.array(TerminalDependencyEvidenceSchema).parse(evidenceInput);
  const evidenceNodeIds = evidence.map(({ nodeId }) => nodeId);
  if (new Set(evidenceNodeIds).size !== evidenceNodeIds.length) {
    throw new Error(`${purpose} dependency evidence contains a duplicate node identity`);
  }
  const additional = evidence.filter(entry => !expectedIds.includes(entry.nodeId) && entry.state === "delegation-resolved");
  const extras = evidenceNodeIds.filter(nodeId => !expectedIds.includes(nodeId) && !additional.some(entry => entry.nodeId === nodeId));
  const missing = expectedIds.filter((nodeId) => !evidenceNodeIds.includes(nodeId));
  if (extras.length > 0 || missing.length > 0) {
    throw new Error(
      `${purpose} dependency evidence does not match authenticated dependsOn; `
      + `missing=${missing.join(",") || "none"} extra=${extras.join(",") || "none"}`,
    );
  }
  const byNode = new Map(evidence.map((entry) => [entry.nodeId, entry]));
  return { expectedIds, additional, byNode };
}

// Preview and terminal results use identical dependency checks.
export function resolveTerminalDependencies(
  { descriptor, nodes, dependencySchemaHashes, dependencySpecFor, omissionOfNode, stepOmissions }: TerminalDependencyContext,
  request: TerminalDependencyRequest,
): Readonly<{ outputs: Record<string, unknown>; dependencies: TerminalDependencyRecord[] }> {
  const { id } = descriptor;
  const { currentRun, expectedDependencies, purpose, allowChildPreviews = false, schemaReader } = request;
  const { expectedIds, additional, byNode } = indexTerminalEvidence(request);
  const outputs: Record<string, unknown> = {};
  const dependencies: TerminalDependencyRecord[] = [...expectedDependencies, ...dependencySpecFor(additional.map(entry => entry.nodeId), purpose)].map((expected) => {
    const entry = byNode.get(expected.nodeId);
    if (entry === undefined) throw new Error(`${purpose} dependency ${expected.nodeId} is missing`);
    if (entry.state === "gate-resolved") {
      return resolveGateDependency(entry, outputs, id, nodes, dependencySchemaHashes, currentRun, purpose, schemaReader);
    }
    const sourceParent = entry.state === "delegation-resolved" || entry.state === "child-resolved"
      ? entry.parentRunId === currentRun.envelope.runId
        ? { runId: currentRun.envelope.runId, attempt: currentRun.envelope.attempt }
        : currentRun.envelope.continuation?.sources.find(source => source.runId === entry.parentRunId)
      : undefined;
    if (entry.state === "delegation-resolved") {
      return resolveDelegationDependency(entry, outputs, id, nodes, currentRun, purpose, allowChildPreviews, schemaReader, expectedIds, sourceParent);
    }
    if (entry.state === "child-resolved") {
      return resolveChildDependency(entry, outputs, id, nodes, purpose, schemaReader, sourceParent);
    }
    if (entry.state === "asserted") {
      return resolveAssertedDependency(entry, outputs, id, nodes, dependencySchemaHashes, omissionOfNode, currentRun, purpose, expected);
    }
    if (entry.state === "not-run") {
      return resolveNotRunDependency(entry, outputs, stepOmissions, currentRun, purpose, expected);
    }
    return resolveResolvedDependency(entry, outputs, descriptor, id, nodes, dependencySchemaHashes, currentRun, purpose, schemaReader);
  });
  return Object.freeze({ outputs, dependencies });
}

type TerminalSourceParent = Pick<WorkflowTerminalRun["envelope"], "runId" | "attempt"> | undefined;

function resolveGateDependency(
  entry: Extract<TerminalDependencyEvidence, { state: "gate-resolved" }>,
  outputs: Record<string, unknown>,
  id: string,
  nodes: TerminalDependencyContext["nodes"],
  dependencySchemaHashes: TerminalDependencyContext["dependencySchemaHashes"],
  currentRun: WorkflowTerminalRun,
  purpose: string,
  schemaReader: EvidenceSchemaReader | undefined,
): TerminalDependencyRecord {
  const node = nodeByIdOrThrow(id, nodes, entry.nodeId, purpose);
  const gate = entry.gate;
  if (node.kind !== "gate" || (schemaReader?.({ kind: "gate-result", id: canonicalJsonStringify([gate.runId, gate.gateId]) }, gate, gate.result.schemaHash, deriveSchemaHash(node.result, "output")) ?? gate.result.schemaHash) !== dependencySchemaHashes.get(entry.nodeId)
    || (node.resolvedBy === "operator" ? !("commandId" in gate) : !("source" in gate) || gate.source.kind !== node.resolvedBy)
    || gate.runId !== currentRun.envelope.runId && !currentRun.envelope.continuation?.gates.some(reference => reference.runId === gate.runId && reference.nodeId === entry.nodeId)) {
    throw new Error("terminal-gate-dependency-identity-mismatch");
  }
  const receipt = terminalGateDependencyRecord(entry.nodeId, gate);
  outputs[entry.nodeId] = node.result.parse(gate.result.value);
  return receipt;
}

function resolveDelegationDependency(
  entry: Extract<TerminalDependencyEvidence, { state: "delegation-resolved" }>,
  outputs: Record<string, unknown>,
  id: string,
  nodes: TerminalDependencyContext["nodes"],
  currentRun: WorkflowTerminalRun,
  purpose: string,
  allowChildPreviews: boolean,
  schemaReader: EvidenceSchemaReader | undefined,
  expectedIds: readonly NodeId[],
  sourceParent: TerminalSourceParent,
): TerminalDependencyRecord {
  const node = nodeByIdOrThrow(id, nodes, entry.nodeId, purpose);
  if (node.kind !== "child-run" || sourceParent === undefined || entry.edgeId !== node.edgeId
    || entry.invocationCommandId !== delegationInvocationCommandId({ runId: sourceParent.runId, attempt: sourceParent.attempt, nodeId: node.id, revision: entry.manifest.revision })
    || entry.manifest.cardinality !== node.cardinality || entry.manifest.join !== node.join
    || canonicalJsonStringify(entry.manifest.policy) !== canonicalJsonStringify(node.policy)
    || (schemaReader?.({ kind: "delegation-input", id: entry.manifest.manifestId }, entry.manifest, entry.manifest.inputSchemaHash, deriveSchemaHash(node.target.input, "input")) ?? entry.manifest.inputSchemaHash) !== deriveSchemaHash(node.target.input, "input")
    || (schemaReader?.({ kind: "delegation-result", id: entry.manifest.manifestId }, entry.manifest, entry.manifest.resultSchemaHash, deriveSchemaHash(node.target.result, "output")) ?? entry.manifest.resultSchemaHash) !== deriveSchemaHash(node.target.result, "output")
    || entry.children.some(child => child.run.envelope.workflow !== node.target.id || child.run.envelope.dryRun !== currentRun.envelope.dryRun)) throw new Error("terminal-delegation-dependency-identity-mismatch");
  const resolution = resolveDelegationEvidenceOutput(entry, node.target.result, schemaReader);
  if (resolution.kind === "preview") {
    if (!allowChildPreviews || !currentRun.envelope.dryRun) throw new Error("terminal-preview-is-not-workflow-output");
  } else if (expectedIds.includes(entry.nodeId)) outputs[entry.nodeId] = resolution.output;
  return terminalDelegationDependencyRecord(entry);
}

function resolveChildDependency(
  entry: Extract<TerminalDependencyEvidence, { state: "child-resolved" }>,
  outputs: Record<string, unknown>,
  id: string,
  nodes: TerminalDependencyContext["nodes"],
  purpose: string,
  schemaReader: EvidenceSchemaReader | undefined,
  sourceParent: TerminalSourceParent,
): TerminalDependencyRecord {
  const node = nodeByIdOrThrow(id, nodes, entry.nodeId, purpose);
  if (node.kind !== "child-run" || node.await !== "terminal" || node.cardinality !== "one" || node.join !== "one") throw new Error("terminal-child-dependency-shape-mismatch");
  const child = entry.childRun;
  const result = RunResultRecordSchema.parse(entry.result);
  if (readRunPreviewResult(result) !== undefined) throw new Error("terminal-child-preview-requires-group");
  if (sourceParent === undefined || entry.edgeId !== node.edgeId
    || child.workflowId !== node.target.id || result.runId !== child.runId || result.workflowId !== child.workflowId
    || result.attempt !== child.attempt || result.descriptorVersion !== child.descriptorVersion
    || result.contractFingerprint !== child.contractFingerprint || (schemaReader?.({ kind: "run-result", id: result.runId }, result, result.resultSchemaHash, deriveSchemaHash(node.target.result, "output")) ?? result.resultSchemaHash) !== deriveSchemaHash(node.target.result, "output")) throw new Error("terminal-child-dependency-identity-mismatch");
  const output = node.target.result.parse(result.result.value);
  outputs[entry.nodeId] = { state: "done", runId: child.runId, itemId: child.itemId, output };
  return { state: "child-resolved", nodeId: entry.nodeId, parentRunId: entry.parentRunId, edgeId: entry.edgeId,
    child: { runId: child.runId, itemId: child.itemId, workflowId: child.workflowId, attempt: child.attempt,
      descriptorVersion: child.descriptorVersion, contractFingerprint: child.contractFingerprint,
      resultSchemaHash: result.resultSchemaHash, resultDigest: result.resultDigest, dependencyDigest: result.dependencyDigest },
    ...(result.operationSources === undefined ? {} : { operationSources: result.operationSources }),
    ...(result.operationLineage === undefined ? {} : { operationLineage: result.operationLineage }) };
}

function resolveAssertedDependency(
  entry: Extract<TerminalDependencyEvidence, { state: "asserted" }>,
  outputs: Record<string, unknown>,
  id: string,
  nodes: TerminalDependencyContext["nodes"],
  dependencySchemaHashes: TerminalDependencyContext["dependencySchemaHashes"],
  omissionOfNode: TerminalDependencyContext["omissionOfNode"],
  currentRun: WorkflowTerminalRun,
  purpose: string,
  expected: WorkflowTerminalResultExecution["dependencies"][number],
): TerminalDependencyRecord {
  if (expected.assertable !== true) {
    throw new Error(`${purpose} dependency ${entry.nodeId} is not producible by any step omission and cannot be asserted`);
  }
  const declaredStep = omissionOfNode.get(String(entry.nodeId))?.step;
  if (declaredStep !== entry.step) {
    throw new Error(
      `${purpose} dependency ${entry.nodeId} is asserted for step "${entry.step}", `
      + `but its declared omittable step is "${declaredStep ?? "(none)"}"`,
    );
  }
  if (!(currentRun.envelope.stepOmissions ?? []).some((omission) => omission.step === entry.step)) {
    throw new Error(`${purpose} dependency ${entry.nodeId} is asserted for step "${entry.step}", which this run did not omit`);
  }
  const assertedNode = nodeByIdOrThrow(id, nodes, entry.nodeId, purpose);
  const assertedBinding = terminalEvidenceOf(assertedNode);
  if (assertedBinding === undefined) {
    throw new Error(`${id}: ${purpose} dependency ${entry.nodeId} owns no output schema`);
  }
  const assertedSchemaHash = dependencySchemaHashes.get(entry.nodeId);
  if (entry.output.schemaHash !== assertedSchemaHash) {
    throw new Error(
      `${purpose} dependency ${entry.nodeId} asserted output schema `
      + `${entry.output.schemaHash} does not match ${assertedSchemaHash}`,
    );
  }
  outputs[entry.nodeId] = assertedBinding.project(entry.output.value, `${purpose} dependency ${entry.nodeId}`);
  return {
    state: "asserted",
    nodeId: entry.nodeId,
    step: entry.step,
    assertedAt: entry.assertedAt,
    outputSchemaHash: entry.output.schemaHash,
    outputDigest: deriveCheckpointOutputDigest(entry.output),
  };
}

function resolveNotRunDependency(
  entry: Extract<TerminalDependencyEvidence, { state: "not-run" }>,
  outputs: Record<string, unknown>,
  stepOmissions: TerminalDependencyContext["stepOmissions"],
  currentRun: WorkflowTerminalRun,
  purpose: string,
  expected: WorkflowTerminalResultExecution["dependencies"][number],
): TerminalDependencyRecord {
  if (entry.reason === "operator-asserted") {
    throw new Error(
      `${purpose} dependency ${entry.nodeId} cannot be marked not-run as operator-asserted; `
      + "an asserted node carries its output in the asserted evidence arm",
    );
  }
  if (entry.reason === "step-omitted" || entry.reason === "required-evidence-unavailable") {
    if (expected.omittable !== true) {
      throw new Error(`${purpose} dependency ${entry.nodeId} belongs to no omittable step and cannot be marked step-omitted`);
    }
    const omission = stepOmissions.find(spec => spec.off !== undefined && spec.skips?.includes(entry.nodeId) === true);
    if (omission !== undefined && !currentRun.envelope.stepOmissions?.some(entry => entry.workflow === undefined && entry.step === omission.step)) {
      throw new Error(`${purpose} dependency ${entry.nodeId} is marked step-omitted but this run did not omit "${omission.step}"`);
    }
    outputs[entry.nodeId] = undefined;
    return { state: "not-run", nodeId: entry.nodeId, reason: entry.reason };
  }
  if (expected.notRunReason === undefined) {
    throw new Error(`${purpose} dependency ${entry.nodeId} is unconditional and cannot be marked not-run`);
  }
  if (entry.reason !== expected.notRunReason) {
    throw new Error(
      `${purpose} dependency ${entry.nodeId} not-run reason ${entry.reason} `
      + `does not match authenticated reason ${expected.notRunReason}`,
    );
  }
  outputs[entry.nodeId] = undefined;
  return { state: "not-run", nodeId: entry.nodeId, reason: entry.reason };
}

function resolveResolvedDependency(
  entry: Extract<TerminalDependencyEvidence, { state: "resolved" }>,
  outputs: Record<string, unknown>,
  descriptor: TerminalDependencyContext["descriptor"],
  id: string,
  nodes: TerminalDependencyContext["nodes"],
  dependencySchemaHashes: TerminalDependencyContext["dependencySchemaHashes"],
  currentRun: WorkflowTerminalRun,
  purpose: string,
  schemaReader: EvidenceSchemaReader | undefined,
): TerminalDependencyRecord {
  const checkpoint = entry.checkpoint;
  if (checkpoint.nodeId !== entry.nodeId) {
    throw new Error(`${purpose} dependency ${entry.nodeId} carries checkpoint ${checkpoint.nodeId}`);
  }
  if (checkpoint.workflowId !== currentRun.envelope.workflow
    || checkpoint.itemId !== currentRun.envelope.itemId) {
    throw new Error(
      `${purpose} dependency ${entry.nodeId} checkpoint belongs to `
      + `${checkpoint.workflowId}/${checkpoint.itemId}, not `
      + `${currentRun.envelope.workflow}/${currentRun.envelope.itemId}`,
    );
  }
  if (checkpoint.attempt > currentRun.envelope.attempt) {
    throw new Error(
      `${purpose} dependency ${entry.nodeId} checkpoint attempt ${String(checkpoint.attempt)} `
      + `is newer than run attempt ${String(currentRun.envelope.attempt)}`,
    );
  }
  if (checkpoint.descriptorVersion !== descriptor.version
    || checkpoint.contractFingerprint !== descriptor.contractFingerprint) {
    throw new Error(
      `${purpose} dependency ${entry.nodeId} checkpoint descriptor binding does not match ${descriptor.id}`,
    );
  }
  const node = nodeByIdOrThrow(id, nodes, entry.nodeId, purpose);
  const binding = terminalEvidenceOf(node);
  if (binding === undefined) {
    throw new Error(`${id}: ${purpose} dependency ${entry.nodeId} owns no output schema`);
  }
  const outputSchemaHash = dependencySchemaHashes.get(entry.nodeId);
  if (outputSchemaHash === undefined || (schemaReader?.({ kind: "task-output", id: checkpointRecordKey(checkpoint) }, checkpoint, checkpoint.output.schemaHash, outputSchemaHash) ?? checkpoint.output.schemaHash) !== outputSchemaHash) {
    throw new Error(
      `${purpose} dependency ${entry.nodeId} checkpoint output schema `
      + `${checkpoint.output.schemaHash} does not match ${outputSchemaHash}`,
    );
  }
  outputs[entry.nodeId] = binding.project(
    checkpoint.output.value,
    `${purpose} dependency ${entry.nodeId}`,
    { checkpoint, schemaReader },
  );
  return {
    state: "resolved",
    nodeId: entry.nodeId,
    checkpoint: {
      workflowId: checkpoint.workflowId,
      itemId: checkpoint.itemId,
      attempt: checkpoint.attempt,
      claimGeneration: checkpoint.claimGeneration,
      runId: checkpoint.runId,
    },
    outputSchemaHash: checkpoint.output.schemaHash,
    descriptorVersion: checkpoint.descriptorVersion,
    contractFingerprint: checkpoint.contractFingerprint,
    implFingerprint: checkpoint.implFingerprint,
    outputDigest: deriveCheckpointOutputDigest(checkpoint.output),
    provenanceDigest: deriveCheckpointProvenanceDigest(checkpoint.provenance),
    ...(checkpoint.operationSources === undefined ? {} : { operationSources: checkpoint.operationSources }),
  };
}

// The descriptor retains its issuer. Other instances cannot mint tokens it accepts.
export function createTerminalResultAuthority() {
  const RUN_RESULT_AUTHORIZATIONS = new WeakMap<
    object,
    Readonly<{ result: string; currentRun: string }>
  >();

  // WeakMap membership binds authority to exact result bytes and the settling run.
  const sealTerminalRecord = (
    currentRun: WorkflowTerminalRun,
    result: RunResultRecord,
  ): Readonly<{ record: RunResultRecord; authorization: object }> => {
    const authorization = Object.freeze({});
    RUN_RESULT_AUTHORIZATIONS.set(authorization, Object.freeze({
      result: canonicalJsonStringify(result),
      currentRun: canonicalJsonStringify(currentRun),
    }));
    return Object.freeze({ record: result, authorization });
  };

  // WeakMap membership authenticates the result; copied tokens carry no authority.
  function assertWorkflowRunResultAuthorization(
    authorization: object | undefined,
    result: RunResultRecord,
    currentRun: object,
  ): void {
    const sealed = authorization === undefined
      ? undefined
      : RUN_RESULT_AUTHORIZATIONS.get(authorization);
    if (sealed === undefined
      || sealed.result !== canonicalJsonStringify(result)
      || sealed.currentRun !== canonicalJsonStringify(currentRun)) {
      throw new Error(
        `run result ${result.runId} lacks factory-authenticated terminal-result authorization`,
      );
    }
  }

  return { sealTerminalRecord, assertWorkflowRunResultAuthorization };
}

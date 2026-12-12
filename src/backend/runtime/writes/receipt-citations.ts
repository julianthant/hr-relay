import type { descriptorRuntimeNodes } from "../../../workflow-kit/workflow.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deriveCheckpointOutputDigest, deriveCheckpointProvenanceDigest, terminalGateDependencyRecord, terminalDelegationDependencyRecord, type RunResultRecord } from "../../../models/run/result.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { ReceiptDerivationBindingInput } from "./receipt-derivation-binding.js";

type Evidence = NonNullable<ReceiptDerivationBindingInput["delegations"]>[number];
type Nodes = ReturnType<typeof descriptorRuntimeNodes>;

function mismatchedEdge(input: ReceiptDerivationBindingInput, node: Extract<Nodes[number], { kind: "child-run" }>, evidence: Evidence) {
  return evidence.edgeId !== node.edgeId || evidence.manifest.edgeId !== node.edgeId
    || (input.schemaReader?.({ kind: "delegation-input", id: evidence.manifest.manifestId }, evidence.manifest, evidence.manifest.inputSchemaHash, deriveSchemaHash(node.target.input, "input")) ?? evidence.manifest.inputSchemaHash) !== deriveSchemaHash(node.target.input, "input")
    || (input.schemaReader?.({ kind: "delegation-result", id: evidence.manifest.manifestId }, evidence.manifest, evidence.manifest.resultSchemaHash, deriveSchemaHash(node.target.result, "output")) ?? evidence.manifest.resultSchemaHash) !== deriveSchemaHash(node.target.result, "output")
    || evidence.manifest.cardinality !== node.cardinality || evidence.manifest.join !== node.join
    || evidence.children.some(child => child.run.envelope.workflow !== node.target.id)
    || canonicalJsonStringify(evidence.manifest.policy) !== canonicalJsonStringify(node.policy);
}

export function checkDelegations(input: ReceiptDerivationBindingInput, nodes: Nodes, graphGaps: string[]) {
  const { run, result } = input;
  const delegationIds = new Set<string>();
  const delegationOwners = new Set([run.envelope.runId, ...(run.envelope.continuation?.sources.map(source => source.runId) ?? [])]);
  for (const evidence of input.delegations ?? []) {
    const node = nodes.find(candidate => candidate.id === evidence.nodeId);
    const retained = result?.dependencies.find(dependency => dependency.nodeId === evidence.nodeId);
    if (delegationIds.has(evidence.nodeId) || node?.kind !== "child-run"
      || !delegationOwners.has(evidence.parentRunId) || evidence.manifest.parentRunId !== evidence.parentRunId
      || mismatchedEdge(input, node, evidence)
      || retained === undefined || canonicalJsonStringify(retained) !== canonicalJsonStringify(terminalDelegationDependencyRecord(evidence))) {
      graphGaps.push(`delegation evidence for "${evidence.nodeId}" does not match its native terminal dependency and declared edge`);
    }
    delegationIds.add(evidence.nodeId);
  }
  return delegationIds;
}

export function assertReceiptOwner(input: ReceiptDerivationBindingInput, result: RunResultRecord) {
  const envelope = input.run.envelope;
  if (result.runId !== envelope.runId || result.workflowId !== envelope.workflow || result.attempt !== envelope.attempt
    || result.contractFingerprint !== envelope.contractFingerprint || result.configSnapshotId !== envelope.configSnapshotId
    || result.configFingerprint !== envelope.configFingerprint || result.descriptorVersion !== envelope.descriptorVersion
  ) throw new Error("receipt-settlement-owner-mismatch");
  requireCompletion(input, result);
}

function requireCompletion(input: ReceiptDerivationBindingInput, result: RunResultRecord) {
  const envelope = input.run.envelope;
  if (canonicalJsonStringify(result.continuation ?? null) !== canonicalJsonStringify(envelope.continuation ?? null)
    || input.run.lifecycle.state !== "terminal" || result.createdAt !== input.run.lifecycle.endedAt
    || (input.run.lifecycle.outcome === "done" && (input.run.completion?.kind !== "done"
      || input.run.completion.resultDigest !== result.resultDigest))) throw new Error("receipt-settlement-owner-mismatch");
}

type Dependency = RunResultRecord["dependencies"][number];

function checkCheckpoint(matches: readonly RunCheckpointRecord[], dependency: Extract<Dependency, { state: "resolved" }>) {
  const row = matches.find(candidate => candidate.runId === dependency.checkpoint.runId
    && candidate.itemId === dependency.checkpoint.itemId && candidate.attempt === dependency.checkpoint.attempt
    && candidate.claimGeneration === dependency.checkpoint.claimGeneration);
  if (row === undefined || row.assertion !== undefined || row.contractFingerprint !== dependency.contractFingerprint
    || row.descriptorVersion !== dependency.descriptorVersion || row.implFingerprint !== dependency.implFingerprint
    || row.output.schemaHash !== dependency.outputSchemaHash || deriveCheckpointOutputDigest(row.output) !== dependency.outputDigest
    || deriveCheckpointProvenanceDigest(row.provenance) !== dependency.provenanceDigest
    || canonicalJsonStringify(row.operationSources ?? null) !== canonicalJsonStringify(dependency.operationSources ?? null)) {
    throw new Error(`receipt-checkpoint-citation-mismatch: ${dependency.nodeId}`);
  }
}

export function checkCitations(input: ReceiptDerivationBindingInput, result: RunResultRecord) {
  const delegations = input.delegations ?? [];
  const cited = result.dependencies.filter(dep => dep.state === "child-resolved" || dep.state === "delegation-resolved");
  if (cited.length !== delegations.length) throw new Error("receipt-delegation-citation-mismatch");
  for (const dependency of result.dependencies) {
    checkCitation(input, result, dependency, delegations);
  }
}

function checkCitation(input: ReceiptDerivationBindingInput, result: RunResultRecord, dependency: Dependency, delegations: readonly Evidence[]) {
  const matches = input.checkpoints.filter(row => row.nodeId === dependency.nodeId);
  switch (dependency.state) {
    case "resolved": {
      checkCheckpoint(matches, dependency);
      break;
    }
    case "asserted":
      if (!matches.some(row => row.runId === result.runId && row.attempt === result.attempt
        && row.assertion?.step === dependency.step && row.assertion.assertedAt === dependency.assertedAt
        && row.output.schemaHash === dependency.outputSchemaHash && deriveCheckpointOutputDigest(row.output) === dependency.outputDigest)) {
        throw new Error(`receipt-assertion-citation-mismatch: ${dependency.nodeId}`);
      }
      break;
    case "not-run":
      if (matches.some(row => row.runId === result.runId && row.attempt === result.attempt)) throw new Error(`receipt-not-run-conflict: ${dependency.nodeId}`);
      break;
    case "gate-resolved": {
      const gate = input.gateResults?.find(row => row.runId === dependency.gate.runId && row.nodeId === dependency.nodeId);
      if (gate === undefined || canonicalJsonStringify(terminalGateDependencyRecord(dependency.nodeId, gate)) !== canonicalJsonStringify(dependency)) {
        throw new Error(`receipt-gate-citation-mismatch: ${dependency.nodeId}`);
      }
      break;
    }
    case "child-resolved":
    case "delegation-resolved": {
      const evidence = delegations.find(row => row.nodeId === dependency.nodeId);
      if (evidence === undefined || canonicalJsonStringify(terminalDelegationDependencyRecord(evidence)) !== canonicalJsonStringify(dependency)) {
        throw new Error("receipt-delegation-citation-mismatch");
      }
      break;
    }
  }
}

import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { deriveCheckpointOutputDigest, resolveDelegationEvidenceOutput, type DelegationTerminalEvidence, type TerminalNotRunReason } from "../../../models/run/result.js";
import { OnbaseImportOutputSchema } from "../../../models/systems/onbase/import-document.js";
import type { AnyTaskContract } from "../../../models/task/task-contract.js";
import { evidenceLeaves, type EvidenceValueScope } from "../../../models/trust/evidence-classification.js";
import { evidenceEntryRef } from "../../../models/trust/evidence-identity.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import type { EvidenceEntryId } from "../../../rules/identity/ids.js";
import { workflowTerminalResultExecution } from "../../../workflow-kit/workflow.js";
import { VerifiedWriteDispositionSchema } from "../../../models/write-safety/write-resolution.js";
import type { NodeEvidence, ReceiptContext } from "./receipt-entries.js";
import { transactionOutputValue, transactionAction } from "./receipt-write-proof.js";
import { provenanceFor, pickCheckpoint, checkpointReuse, emitAssertedNodeEvidence, observationFact } from "./receipt-observations.js";
import { visitGate } from "./receipt-gates.js";

function contractOf(node: RuntimeFlowNode): AnyTaskContract | undefined {
  if (node.kind === "task") return node.uses;
  if (node.kind === "transaction") return node.commit.uses;
  return undefined;
}

function contractOutputOf(node: RuntimeFlowNode, record: RunCheckpointRecord): unknown {
  if (node.kind !== "transaction") return record.output.value;
  return transactionOutputValue(record);
}

function scopeOf(node: RuntimeFlowNode): EvidenceValueScope {
  const contract = contractOf(node);
  if (contract === undefined) {
    throw new Error(`node "${node.id}" (${node.kind}) owns no task contract and has no evidence scope`);
  }
  return { kind: "task-output", taskId: contract.id };
}

function isLocalProjection(contract: AnyTaskContract): boolean {
  return contract.id.startsWith("workflow:");
}

function finiteFreshnessLimit(contract: AnyTaskContract): number | undefined {
  if (contract.effect !== "read") return undefined;
  const limit = contract.freshness.defaultMaxAgeMs;
  return Number.isFinite(limit) && limit > 0 ? Math.trunc(limit) : undefined;
}

const NOT_RUN_SENTENCE: Record<TerminalNotRunReason, (id: string) => string> = {
  "condition-false": (id) => `node "${id}" did not run: its declared \`when\` condition was false for this run's input`,
  "branch-not-selected": (id) => `node "${id}" did not run: the branch controller selected another case`,
  "step-omitted": (id) => `node "${id}" did not run: the operator omitted its step at start`,
  "required-evidence-unavailable": (id) => `node "${id}" did not run: required evidence was unavailable after a Start omission`,

  "operator-asserted": (id) => `node "${id}" did not run: the operator asserted its facts at start`,
};

const verifiedOnbaseOutput = OnbaseImportOutputSchema.extend({ disposition: VerifiedWriteDispositionSchema });
function hasVerifiedOnbaseFiling(node: RuntimeFlowNode, delegations: readonly DelegationTerminalEvidence[], schemaReader?: EvidenceSchemaReader): boolean {
  if (node.kind !== "child-run" || node.id !== "onbase-filing" || node.join !== "all-settled" || node.target.id !== "onbase") return false;
  const evidence = delegations.find(row => row.nodeId === node.id && row.children.length === 1), child = evidence?.children[0];
  if (evidence === undefined || child?.run.completion?.kind !== "done") return false;
  const { envelope } = child.run;
  if (envelope.dryRun || child.result.runId !== envelope.runId || child.result.attempt !== envelope.attempt || child.run.completion.resultDigest !== child.result.resultDigest) return false;
  const resolved = resolveDelegationEvidenceOutput(evidence, node.target.result, schemaReader);
  return resolved.kind === "ordinary" && verifiedOnbaseOutput.safeParse(child.result.result.value).success;
}

function verifyAssertions(context: ReceiptContext) {
  const { result, checkpoints, envelope } = context;
  for (const cited of result.dependencies) {
    if (cited.state !== "asserted") continue;
    const nodeId = cited.nodeId;
    const stored = pickCheckpoint(checkpoints, nodeId, envelope, cited);
    if (stored?.assertion === undefined) {
      throw new Error(
        `run ${envelope.runId}'s terminal record cites node "${nodeId}" as asserted for step "${cited.step}", `
        + "and authority holds no checkpoint row marked as an assertion for it; a receipt may not "
        + "describe an operator assertion no durable row carries",
      );
    }
    if (stored.assertion.step !== cited.step || stored.assertion.assertedAt !== cited.assertedAt) {
      throw new Error(
        `run ${envelope.runId}'s checkpoint for node "${nodeId}" was asserted for step `
        + `"${stored.assertion.step}" at ${stored.assertion.assertedAt}, and its terminal record cites step `
        + `"${cited.step}" at ${cited.assertedAt}; the two authorities disagree about this assertion`,
      );
    }

    if (stored.output.schemaHash !== cited.outputSchemaHash) {
      throw new Error(
        `run ${envelope.runId}'s asserted checkpoint for node "${nodeId}" was parsed with output schema `
        + `${stored.output.schemaHash}, and its terminal record cites ${cited.outputSchemaHash}; the two `
        + "authorities disagree about which schema bound this assertion's value",
      );
    }
    const storedDigest = deriveCheckpointOutputDigest(stored.output);
    if (storedDigest !== cited.outputDigest) {
      throw new Error(
        `run ${envelope.runId}'s asserted checkpoint for node "${nodeId}" disagrees with its terminal output binding; `
        + "the terminal derive did not consume the value "
        + "this row carries",
      );
    }
  }
}

function indexNodes(context: ReceiptContext) {
  const { result, descriptor, entryId, nodes, checkpoints, envelope } = context;
  const terminalByNode = new Map(result.dependencies.map(dependency => [String(dependency.nodeId), dependency]));
  verifyAssertions(context);
  const terminalDependencies = new Set(
    workflowTerminalResultExecution(descriptor).dependsOn.map(String),
  );

  const terminalResultVerificationId = entryId("verification", "completion.terminal-result");
  const byNode = new Map<string, NodeEvidence>();
  for (const node of nodes) {
    const id = String(node.id);
    const dependency = terminalByNode.get(id);
    byNode.set(id, {
      node,
      record: pickCheckpoint(checkpoints, id, envelope, dependency),
      notRun: dependency?.state === "not-run" ? dependency.reason : undefined,
      verificationId: entryId("verification", `node.${id}`),
      factIds: new Map(),
      values: new Map(),
    });
  }

  const declaredDetails = new Set(
    descriptor.details.flatMap((detail) => "nodeId" in detail.source ? [`${detail.source.nodeId}\u0000${detail.source.fieldPath}`] : []),
  );
  return { ...context, terminalByNode, terminalDependencies, terminalResultVerificationId, byNode, declaredDetails };
}

export type Walk = ReturnType<typeof indexNodes>;
export type NodeRow = Walk & { id: string; node: RuntimeFlowNode; evidence: NodeEvidence };
export type TaskRow = NodeRow & { record: RunCheckpointRecord; contract: AnyTaskContract };

export function walkNodes(context: ReceiptContext) {
  const walk = indexNodes(context);
  const { nodes, byNode } = walk;
  for (const node of nodes) {
    const id = String(node.id);
    const evidence = byNode.get(id);
    if (evidence === undefined) continue;
    visitNode({ ...walk, node, evidence, id });
  }
  return walk;
}

function visitNode(context: NodeRow) {
  const { node, evidence, id, composition, declaredDetails, entryId, omittedSteps, envelope, terminalByNode, observations, decisions, verification } = context;
  const { record } = evidence;
  const contract = contractOf(node);
  if (node.kind === "gate" && visitGate({ ...context, node })) return;
  if (record === undefined) return missingNode(context);
  if (contract === undefined) {
    throw new Error(`node "${id}" stored a checkpoint but owns no task contract to interpret it`);
  }
  if (record.assertion !== undefined) {
    emitAssertedNodeEvidence({
      composition,
      assertion: record.assertion,
      record,
      node,
      nodeId: id,
      taskId: contract.id,
      scope: scopeOf(node),
      declaredDetails,
      entryId,
      evidence,
      omittedSteps,
      runId: envelope.runId,
      citedResolved: terminalByNode.get(id)?.state === "resolved",
      observations,
      decisions,
      verification,
    });
    return;
  }
  observedNode({ ...context, record, contract });
}

function missingNode(context: NodeRow) {
  const { evidence, entryId, id, decisions, terminalResultVerificationId, verification, descriptor, terminalDependencies, retained, node, delegations, input } = context;
  const reason = evidence.notRun;
  if (reason !== undefined) {
    const decisionId = entryId("decision", `not-run.${id}`);
    decisions.push({
      id: decisionId,
      kind: "branch",
      outcome: "not-taken",
      reason: NOT_RUN_SENTENCE[reason](id),
      evidence: [evidenceEntryRef(terminalResultVerificationId)],
    });
    verification.push({
      id: evidence.verificationId,
      obligation: `node.${id}`,
      mandatory: false,
      verdict: "absent",
      evidence: [evidenceEntryRef(decisionId)],
    });
  } else {
    const filingVerified = descriptor.id === "emergency-contact-member" && terminalDependencies.has(id)
      && retained?.verification.find(row => row.id === evidence.verificationId)?.verdict !== "unknown"
      && hasVerifiedOnbaseFiling(node, delegations, input.schemaReader);
    verification.push({
      id: evidence.verificationId,
      obligation: `node.${id}`,
      mandatory: terminalDependencies.has(id),
      verdict: filingVerified ? "verified" : "unknown",
      evidence: filingVerified ? [evidenceEntryRef(terminalResultVerificationId)] : [],
    });
  }
}

function recordObservations(context: TaskRow, confirmedAction: EvidenceEntryId | undefined) {
  const { node, record, run, envelope, entryId, id, evidence, declaredDetails, observations, composition, contract, byNode } = context;
  const scope = scopeOf(node);
  const replayed = record.runId !== envelope.runId || record.attempt !== envelope.attempt
    || Number(record.claimGeneration) !== Number(run.claimGeneration);
  const checkpointFingerprint = deriveCheckpointOutputDigest(record.output);
  const nodeLeaves = evidenceLeaves(contractOutputOf(node, record));

  for (const leaf of nodeLeaves) {
    const factId = entryId("observation", `${id}.${leaf.path}`);
    evidence.factIds.set(leaf.path, factId);
    evidence.values.set(leaf.path, leaf.value);
    const provenance = provenanceFor(
      record,
      node.kind === "transaction" ? `output.value.${leaf.path}` : leaf.path,
    );
    const mandatory = declaredDetails.has(`${id}\u0000${leaf.path}`);
    observations.push(observationFact({
      composition,
      factId,
      entryId,
      nodeId: id,
      taskId: contract.id,
      leaf,
      scope,
      provenance,
      confirmedAction,
      replayed,
      checkpointFingerprint,
      writtenAt: record.writtenAt,
      upstream: node.dependsOn
        .map((dependency) => byNode.get(String(dependency))?.verificationId)
        .filter((value): value is EvidenceEntryId => value !== undefined),
      mandatory,
      supersededFacts: observations,
    }));
  }
  return replayed;
}

function observedNode(context: TaskRow) {
  const { record, node, contract, actions, entryId, id, decisions, evidence, generatedAt, reuse, warnings, verification, terminalDependencies } = context;
  const occurredAt = record.writtenAt;
  const confirmedAction = node.kind === "transaction" ? transactionAction(context, node) : undefined;
  const replayed = recordObservations(context, confirmedAction);
  if (node.kind !== "transaction") {
    actions.push({
      id: entryId("action", `${id}.read`),
      taskId: contract.id,
      kind: isLocalProjection(contract) ? "local-projection" : "external-read",
      writeState: "not-attempted",
      occurredAt,
    });
    if (contract.subject.kind !== "none") {
      decisions.push({
        id: entryId("decision", `identity.${id}`),
        kind: "identity",
        outcome: "approved",
        reason: `contract ${contract.id} binds the subject by observing `
          + `"${contract.subject.observe}" and matching it ${contract.subject.match} `
          + `${contract.subject.requiredAt}; the task refuses its output on a mismatch, and this `
          + "node returned a schema-valid, provenance-complete output",
        evidence: [evidenceEntryRef(evidence.verificationId)],
      });
    }
  }

  const limit = finiteFreshnessLimit(contract);
  if (limit !== undefined) {
    const checked = checkpointReuse(entryId, id, record, { generatedAt, replayed, limit });
    reuse.push(checked.reuse);
    if (checked.warning !== undefined) warnings.push(checked.warning);
  }

  verification.push({
    id: evidence.verificationId,
    obligation: `node.${id}`,
    mandatory: terminalDependencies.has(id),
    verdict: "verified",
    evidence: [...evidence.factIds.values()].map(evidenceEntryRef),
  });
}

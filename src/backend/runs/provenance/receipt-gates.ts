import { evidenceLeaves, redactEvidenceLeaf, type EvidenceLeaf, type EvidenceValueScope } from "../../../models/trust/evidence-classification.js";
import { evidenceEntryRef } from "../../../models/trust/evidence-identity.js";
import { findSnapshotApprovalDecision, gateDecisionArm, gateDecisionFor } from "../../../models/trust/gate-decisions.js";
import type { GateResultRecord } from "../../../models/workflow/gates.js";
import type { RuntimeFlowNode } from "../../../models/workflow/graph.js";
import { evaluateNodeCondition } from "../../../models/workflow/node-condition.js";
import { stepOmissionFactsSchema } from "../../../models/workflow/step-omission.js";
import { runWorkbookReferenceTypeIds } from "../../../models/dashboard/workbooks.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import type { GateEvidenceInput } from "./receipt-entries.js";
import type { NodeRow } from "./receipt-nodes.js";

export function emitGateEvidence(input: GateEvidenceInput): void {
  const { stored, nodeId } = input;
  const snapshotDecision = findSnapshotApprovalDecision(input.workflowId, nodeId);
  if (snapshotDecision !== undefined) {
    return snapshotEvidence(input);
  }
  if ("source" in stored) return sourceEvidence(input, stored);
  const declaration = gateDecisionFor(input.workflowId, nodeId);
  const leaves = gateFacts(input, stored);
  const { arm, projectedBound } = gateChoice(input, declaration, leaves);
  const { entryId, evidence } = input;
  const continued = stored.runId !== input.currentRunId;
  const decisionId = entryId("decision", `gate.${nodeId}`);
  input.decisions.push({
    id: decisionId,
    kind: "gate",
    outcome: arm.outcome,
    reason: `${arm.summary}: gate "${nodeId}" was resolved \`${arm.value}\` by `
      + `${stored.resolvedBy} at ${stored.resolvedAt} through command ${stored.commandId}`
      + (continued ? ` on source run ${stored.runId}, reused through this run's retained continuation` : "")
      + (projectedBound === undefined
        ? ""
        : `, bound to the identity evidence it was granted on `
          + `(${String(declaration.boundEvidencePath)} ${projectedBound})`)
      + ". The approver and the instant are authority's own fields on the gate result record, "
      + "written by the resolving command, not values the resolving payload claimed",
    evidence: [
      evidenceEntryRef(input.verificationId),
      ...[...evidence.factIds.values()].map(evidenceEntryRef),
    ],
  });

  input.verification.push({
    id: input.verificationId,
    obligation: `node.${nodeId}`,
    mandatory: input.mandatory,
    verdict: "verified",
    evidence: [...evidence.factIds.values()].map(evidenceEntryRef),
  });
}

function snapshotEvidence(input: GateEvidenceInput) {
  const { stored, nodeId, entryId, evidence } = input;
  if ("source" in stored) throw new OcrReviewRefusedError();
  const scope: EvidenceValueScope = { kind: "gate-result", workflowId: input.workflowId, gateId: stored.gateId };
  for (const leaf of evidenceLeaves(stored.result.value)) {
    const factId = entryId("observation", `${nodeId}.${leaf.path}`);
    evidence.factIds.set(leaf.path, factId);
    evidence.values.set(leaf.path, leaf.value);
    input.observations.push({ id: factId, field: leaf.field, mandatory: input.declaredDetails.has(`${nodeId}\u0000${leaf.path}`),
      source: { kind: "gate-result", gateId: stored.gateId, resolvedBy: stored.resolvedBy, resolvedAt: stored.resolvedAt },
      state: "satisfied", value: redactEvidenceLeaf(scope, leaf) });
  }
  const refs = [...evidence.factIds.values()].map(evidenceEntryRef);
  input.decisions.push({ id: entryId("decision", `gate.${nodeId}`), kind: "gate", outcome: "approved",
    reason: `An authenticated operator approved the selected OCR records at ${stored.resolvedAt}; the retained command, current snapshot and exact digest were verified.`,
    evidence: [evidenceEntryRef(input.verificationId), ...refs] });
  input.verification.push({ id: input.verificationId, obligation: `node.${nodeId}`, mandatory: input.mandatory,
    verdict: "verified", evidence: refs });
}

function sourceEvidence(input: GateEvidenceInput, stored: Extract<GateResultRecord, { source: unknown }>) {
  const { nodeId, entryId } = input;
  const factId = entryId("observation", `${nodeId}.sourceEvent`);
  input.observations.push({
    id: factId,
    field: "sourceEvent",
    mandatory: input.mandatory,
    source: {
      kind: "gate-source-event",
      gateId: stored.gateId,
      sourceKind: stored.source.kind,
      sourceId: stored.source.sourceId,
      eventId: stored.source.eventId,
      eventDigest: stored.source.eventDigest,
      correlationDigest: stored.source.correlationDigest,
      attempt: stored.source.attempt,
      resolvedAt: stored.resolvedAt,
    },
    state: "unresolved",
    reason: `source ${stored.source.sourceId} event ${stored.source.eventId} settled gate "${nodeId}"; `
      + "the source event is not a human decision, and this build has no declared semantic interpretation",
  });
  input.verification.push({
    id: input.verificationId,
    obligation: `node.${nodeId}`,
    mandatory: input.mandatory,
    verdict: "unknown",
    evidence: [evidenceEntryRef(factId)],
  });
}

function gateFacts(input: GateEvidenceInput, stored: Exclude<GateResultRecord, { source: unknown }>) {
  const { nodeId, entryId, evidence } = input;
  const scope: EvidenceValueScope = {
    kind: "gate-result",
    workflowId: input.workflowId,
    gateId: stored.gateId,
  };
  const continued = stored.runId !== input.currentRunId;
  const source = continued ? {
    kind: "continued-gate-result" as const, sourceRunId: stored.runId, commandId: stored.commandId,
    gateId: stored.gateId, resolvedBy: stored.resolvedBy, resolvedAt: stored.resolvedAt,
  } : {
    kind: "gate-result" as const,
    gateId: stored.gateId,
    resolvedBy: stored.resolvedBy,
    resolvedAt: stored.resolvedAt,
  };

  const leaves = evidenceLeaves(stored.result.value);
  for (const leaf of leaves) {
    const factId = entryId("observation", `${nodeId}.${leaf.path}`);
    evidence.factIds.set(leaf.path, factId);
    evidence.values.set(leaf.path, leaf.value);
    input.observations.push({
      id: factId,
      field: leaf.field,
      mandatory: input.declaredDetails.has(`${nodeId}\u0000${leaf.path}`),
      source,
      state: "satisfied",
      value: redactEvidenceLeaf(scope, leaf),
    });
  }
  return leaves;
}

function gateChoice(input: GateEvidenceInput, declaration: ReturnType<typeof gateDecisionFor>, leaves: readonly EvidenceLeaf[]) {
  const { nodeId } = input;
  const decided = leaves.find((leaf) => leaf.path === declaration.decisionPath);
  if (decided === undefined) {
    throw new Error(
      `gate "${nodeId}" of ${input.workflowId} stored no leaf at the declared decision path `
      + `"${declaration.decisionPath}" (it stored: ${leaves.map((leaf) => leaf.path).join(", ")}); `
      + "the declaration and the gate's result schema disagree",
    );
  }
  const arm = gateDecisionArm(declaration, decided.value);
  const boundLeaf = declaration.boundEvidencePath === undefined
    ? undefined
    : leaves.find((leaf) => leaf.path === declaration.boundEvidencePath);

  if (boundLeaf !== undefined && typeof boundLeaf.value !== "string") {
    throw new Error(
      `gate "${nodeId}" of ${input.workflowId} declares "${String(declaration.boundEvidencePath)}" as its `
      + "bound evidence and stored a non-string there; a bound-evidence leaf "
      + "must be a single comparable identity",
    );
  }
  const projectedBound = typeof boundLeaf?.value === "string" ? boundLeaf.value : undefined;
  return { arm, projectedBound };
}

export function visitGate(context: GateRow) {
  const { descriptor, id, evidence, envelope, gateResultsByNode, lifecycle, terminalDependencies, declaredDetails, entryId, observations, decisions, verification, composition } = context;
  const snapshotApproval = findSnapshotApprovalDecision(descriptor.id, id);
  const withheld = snapshotApproval !== undefined && evidence.notRun === "step-omitted"
    && descriptor.stepOmissions.some(spec => spec.off === "values" && spec.skipsGatesAndTransactions === true && spec.skips?.includes(id)
      && envelope.stepOmissions?.some(entry => entry.workflow === undefined && entry.step === spec.step
        && stepOmissionFactsSchema(spec.form).safeParse(entry.facts).success));
  if (withheld && gateResultsByNode.has(id)) throw new OcrReviewRefusedError();
  if (skipConditionalGate(context)) return true;
  const stored = gateResultsByNode.get(id);
  if (stored !== undefined) {
    emitGateEvidence({
      stored,
      currentRunId: envelope.runId,
      nodeId: id,
      workflowId: descriptor.id,
      verificationId: evidence.verificationId,
      mandatory: terminalDependencies.has(id),
      declaredDetails,
      entryId,
      evidence,
      observations,
      decisions,
      verification,
      composition,
    });
    return true;
  }
  if (lifecycle.outcome === "done" && snapshotApproval !== undefined && !withheld) throw new OcrReviewRefusedError();
  return false;
}

function skipConditionalGate(context: GateRow) {
  const { node, byNode, id, run, gateResultsByNode, entryId, inputValues, decisions, verification, evidence } = context;
  if (node.resolvedBy === "operator" && node.when !== undefined
    && node.dependsOn.every((dependency) => byNode.get(String(dependency))?.record !== undefined)) {
    const outputs = Object.fromEntries(node.dependsOn.map((dependency) => {
      const upstream = byNode.get(String(dependency))?.record;
      if (upstream === undefined) throw new Error(`conditional gate ${id} lost dependency ${dependency}`);
      return [String(dependency), upstream.output.value];
    }));
    if (!evaluateNodeCondition(node.when, { input: run.input.parsed.value, outputs, references: runWorkbookReferenceTypeIds(run.input.workbookReferences) })) {
      if (gateResultsByNode.has(id)) throw new Error(`inapplicable gate ${id} carries an operator result`);
      const decisionId = entryId("decision", `not-run.${id}`);
      const operand = node.when.of;
      if (operand.from === "input" && !inputValues.has(String(operand.path))) {
        throw new Error(`inapplicable gate ${id} reads input field ${String(operand.path)}, which carries no input fact`);
      }
      decisions.push({
        id: decisionId, kind: "branch", outcome: "not-taken",
        reason: `gate "${id}" was not required by its declared evidence condition; no operator decision was made`,
        evidence: operand.from === "input"
          ? [evidenceEntryRef(entryId("input", String(operand.path)))]
          : node.dependsOn.map((dependency) => evidenceEntryRef(entryId("verification", `node.${dependency}`))),
      });
      verification.push({ id: evidence.verificationId, obligation: `node.${id}`, mandatory: false,
        verdict: "absent", evidence: [evidenceEntryRef(decisionId)] });
      return true;
    }
  }
  return false;
}

type GateRow = NodeRow & { node: Extract<RuntimeFlowNode, { kind: "gate" }> };

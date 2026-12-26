import { masksTransferEvidence } from "../../../../models/workflows/salary-cost-transfer/input.js";
import { operatorFailureSentence } from "../../../../models/failures/error-catalog.js";
import { redactValue } from "../../../../rules/redaction/redaction.js";
import {
  classifyEvidenceLeaf,
  EVIDENCE_FIELD_CLASSIFICATIONS,
  type EvidenceFieldClassification,
  type EvidenceValueScope,
} from "../../../../models/trust/evidence-classification.js";
import { deriveEvidenceEntryId } from "../../../../models/trust/evidence-identity.js";
import { projectReceiptForOperator, type RunEvidenceReceipt } from "../../../../models/trust/evidence.js";

type Fact = RunEvidenceReceipt["observations"][number];
type Field = Extract<Fact, { state: "satisfied" }>["value"];
type Policy = Pick<EvidenceFieldClassification, "classification" | "transform">;
type PolicyFor = (field: Field, source: Fact["source"]) => Policy;

export function maskTransferField({ rawValue: _rawValue, ...field }: Field, policy: Policy): Field {
  if (field.state === "redacted") return field;
  const { classification, transform } = policy;
  if (field.classification !== classification
    || (field.state === "transformed" && field.transform !== transform)
    || (transform === "allow" && field.value !== null && typeof field.value === "object")) {
    throw new Error(`Invalid Salary Cost Transfer receipt field: ${field.key}`);
  }
  if (/(?:^|\.)(?:displayedName|expectedName)$/u.test(field.key)) {
    return { key: field.key, ...redactValue(classification, "drop", field.value) };
  }
  return field.state === "transformed" ? field : { key: field.key, ...redactValue(classification, transform, field.value) };
}

function maskFacts(facts: Fact[], policyFor: PolicyFor): Fact[] {
  return facts.map(fact => fact.state === "unresolved" ? fact : {
    ...fact, value: maskTransferField(fact.value, fact.value.state === "redacted" ? fact.value : policyFor(fact.value, fact.source)),
  });
}

function forScope(scope: EvidenceValueScope): PolicyFor {
  return field => classifyEvidenceLeaf(scope, field.key);
}

function observationPolicy(receipt: RunEvidenceReceipt): PolicyFor {
  const taskIds = new Set(receipt.actions.map(action => action.taskId));
  const declarations = EVIDENCE_FIELD_CLASSIFICATIONS.filter(({ scope }) => scope.kind === "task-output" && taskIds.has(scope.taskId));
  return (field, source) => {
    if ("taskId" in source) return classifyEvidenceLeaf({ kind: "task-output", taskId: source.taskId }, field.key);
    if ("gateId" in source) {
      return classifyEvidenceLeaf({ kind: "gate-result", workflowId: receipt.workflowId, gateId: source.gateId }, field.key);
    }
    const matches = declarations.filter(entry => entry.path === field.key && entry.classification === field.classification);
    const policy = matches[0];
    if (policy === undefined || matches.some(entry => entry.transform !== policy.transform)) {
      throw new Error(`Unresolved Salary Cost Transfer receipt field policy: ${field.key}`);
    }
    return policy;
  };
}

export function isSalaryCostTransferReceipt({ workflowId }: RunEvidenceReceipt): boolean {
  return masksTransferEvidence(workflowId);
}

export function projectRunDetailReceipt(receipt: RunEvidenceReceipt) {
  const value = isSalaryCostTransferReceipt(receipt) ? maskSalaryCostTransferReceipt(receipt) : receipt;
  return projectReceiptForOperator(value);
}

function maskSalaryCostTransferReceipt(receipt: RunEvidenceReceipt): RunEvidenceReceipt {
  const { workflowId, receiptId } = receipt;
  const failureWarning = deriveEvidenceEntryId(receiptId, "warning", "failure");
  return {
    ...receipt,
    input: maskFacts(receipt.input, forScope({ kind: "workflow-input", workflowId })),
    observations: maskFacts(receipt.observations, observationPolicy(receipt)),
    output: maskFacts(receipt.output, forScope({ kind: "workflow-result", workflowId })),
    actions: receipt.actions.map(action => action.proved === undefined ? action : {
      ...action,
      proved: {
        ...action.proved,
        values: action.proved.values.map(field =>
          maskTransferField(field, classifyEvidenceLeaf({ kind: "write-proof", taskId: action.taskId }, field.key))),
      },
    }),
    warnings: receipt.warnings.map(warning => warning.id === failureWarning
      ? { ...warning, summary: operatorFailureSentence(warning.code) } : warning),
  };
}

import { z } from "zod";
import { EvidenceFieldClassificationSchema, type EvidenceFieldClassification, type EvidenceValueScope } from "./evidence-field.js";
import type { EvidenceLeaf } from "./evidence-leaf.js";
import { maskObservedOcrSsn } from "./observed-ocr.js";
import { CompareReferenceFields, referenceComparisonForGate } from "../processing/workbooks/reference-fields.js";
import {
  RedactedFieldSchema,
  redactDiagnosticFields,
  redactValue,
} from "../../rules/redaction/redaction.js";
import { fixtureRows } from "./evidence-classification/fixtures.js";
import { i9CheckRows } from "./evidence-classification/i9-check.js";
import { i9LookupRows } from "./evidence-classification/i9-lookup.js";
import { ocrAndIntakeRows } from "./evidence-classification/ocr-and-intake.js";
import { ocrFormPageRows } from "./evidence-classification/ocr-form-page.js";
import { onbaseRows } from "./evidence-classification/onbase.js";
import { onboardingRows } from "./evidence-classification/onboarding.js";
import { personLookupRows } from "./evidence-classification/person-lookup.js";
import { referenceFieldRows } from "./evidence-classification/reference-fields.js";
import { separationsFixtureRows } from "./evidence-classification/separations-fixtures.js";
import { separationsRows } from "./evidence-classification/separations.js";
import { evidenceScopeKey, taskOutput } from "./evidence-classification/support/row-builders.js";
import * as ucpathReadEvidence from "./evidence-classification/ucpath-check.js";
import { compensationRows, ucpathWriteWorkflowRows } from "./evidence-classification/ucpath-write-workflows.js";
import { payRuleRows, privateElectionField } from "./evidence-classification/kronos-pay-rule.js";

export { evidenceScopeKey, maskObservedOcrSsn };
export {
  EvidenceFieldClassificationSchema, EvidenceLeafPathSchema, EvidenceValueScopeSchema,
  type EvidenceFieldClassification, type EvidenceValueScope,
} from "./evidence-field.js";
export { evidenceLeaves, type EvidenceLeaf } from "./evidence-leaf.js";

function classification(entry: unknown): EvidenceFieldClassification {
  return Object.freeze(EvidenceFieldClassificationSchema.parse(entry));
}

const compensationFields = new Set(compensationRows.map(classification));

const otherRows = [
  ...ucpathWriteWorkflowRows,
  ...payRuleRows,
  ...ucpathReadEvidence.processEidEvidence,
  ...ocrAndIntakeRows,
  ...onboardingRows,
  ...onbaseRows,
  ...i9CheckRows,
  ...i9LookupRows,
  ...ucpathReadEvidence.check,
  ...personLookupRows,
  ...referenceFieldRows,
  ...separationsRows,
  ...ocrFormPageRows,
  ...separationsFixtureRows,
  ...fixtureRows,
];

export const EVIDENCE_FIELD_CLASSIFICATIONS: readonly EvidenceFieldClassification[] = Object.freeze([
  ...compensationFields, ...otherRows.map(classification),
]);

const BY_SCOPE_AND_PATH = new Map<string, EvidenceFieldClassification>();
for (const entry of EVIDENCE_FIELD_CLASSIFICATIONS) {
  const key = `${evidenceScopeKey(entry.scope)}\u0000${entry.path}`;
  const existing = BY_SCOPE_AND_PATH.get(key);
  if (existing !== undefined) {
    throw new Error(
      `evidence classification for ${evidenceScopeKey(entry.scope)} field "${entry.path}" is declared `
      + `twice (${existing.classification}/${existing.transform} and ${entry.classification}/${entry.transform})`,
    );
  }
  BY_SCOPE_AND_PATH.set(key, entry);
}

export function classifyEvidenceLeaf(
  scope: EvidenceValueScope,
  path: string,
): EvidenceFieldClassification {
  if (scope.kind === "gate-result" && path === "decision" && referenceComparisonForGate(scope.gateId) !== undefined) {
    return EvidenceFieldClassificationSchema.parse({ scope, path, classification: "safe-diagnostic", transform: "allow" });
  }
  const entry = BY_SCOPE_AND_PATH.get(`${evidenceScopeKey(scope)}\u0000${path}`);
  if (entry === undefined) {
    throw new z.ZodError([{ code: "custom", path: [path], message:
      `no declared evidence classification for ${evidenceScopeKey(scope)} field "${path}"; `
      + "add it to src/models/trust/evidence-classification.ts — neither a receipt nor an "
      + "observed log ever drops a leaf silently",
    }]);
  }
  return entry;
}

export function keepsEvidenceLeaf(taskId: string, path: string): boolean {
  const declared = BY_SCOPE_AND_PATH.get(`${evidenceScopeKey(taskOutput(taskId))}\u0000${path}`);
  return declared !== undefined && declared.transform !== "drop";
}

export function redactEvidenceLeaf(
  scope: EvidenceValueScope,
  leaf: EvidenceLeaf,
): z.infer<typeof RedactedFieldSchema> {
  const declared = classifyEvidenceLeaf(scope, leaf.path);
  if (compensationFields.has(declared) && (declared.transform === "last4" || declared.transform === "drop")) {
    return RedactedFieldSchema.parse({ key: leaf.path, ...redactValue(declared.classification, "drop", leaf.value) });
  }
  if (leaf.field === "ssn" || scope.kind === "task-output" && scope.taskId === CompareReferenceFields.id && declared.transform === "drop") {
    return RedactedFieldSchema.parse({ key: leaf.path, ...redactValue(declared.classification, declared.transform, leaf.value) });
  }
  const redaction = redactDiagnosticFields([{
    key: leaf.field,
    classification: declared.classification,
    transform: declared.transform,
    value: leaf.value,
  }]);
  const [field] = redaction.fields;
  if (field === undefined || redaction.warnings.length > 0) {
    throw new Error(
      `evidence leaf "${leaf.path}" of ${evidenceScopeKey(scope)} could not be redacted `
      + `as ${declared.classification}/${declared.transform}: ${redaction.warnings.join("; ")}`,
    );
  }
  return RedactedFieldSchema.parse({ ...field, key: leaf.path });
}

export function redactObservedEvidenceLeaf(
  scope: EvidenceValueScope,
  leaf: EvidenceLeaf,
): z.infer<typeof RedactedFieldSchema> {
  return maskObservedOcrSsn(redactEvidenceLeaf(scope, leaf));
}

export function protectWorkflowObservation(workflow: string, task: string, field: z.infer<typeof RedactedFieldSchema>) {
  if (!privateElectionField(workflow, task, field.key)) return field;
  return { key: field.key, ...redactValue("direct-identifier", "drop", null) };
}

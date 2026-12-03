/** Declared evidence classification: redaction is schema-owned, and a receipt's facts are classified where they are declared rather than at the UI. */
import { z } from "zod";
import { JsonValueSchema, type JsonValue } from "../../rules/validation/canonical-json.js";
import { AdmittedAnswerSchema } from "../ocr/extraction.js";
import { OCR_FORMS } from "../ocr/form-registry.js";
import { CompareReferenceFields, referenceComparisonForGate } from "../processing/workbooks/reference-fields.js";
import { GateIdSchema, TaskIdSchema, WorkflowIdSchema } from "../../rules/identity/ids.js";
import {
  DataClassificationSchema,
  EvidenceTransformSchema,
  RedactedFieldSchema,
  evidenceTransformAllowed,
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
import { separationsReferenceRows } from "./evidence-classification/separations-reference.js";
import { separationsRows } from "./evidence-classification/separations.js";
import { evidenceScopeKey } from "./evidence-classification/support/row-builders.js";
import * as ucpathReadEvidence from "./evidence-classification/ucpath-check.js";
import { workStudyRows } from "./evidence-classification/work-study.js";

export { evidenceScopeKey };

/** Where a leaf came from. A path only means something inside one of these. */
export const EvidenceValueScopeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("workflow-input"), workflowId: WorkflowIdSchema }),
  z.strictObject({ kind: z.literal("workflow-result"), workflowId: WorkflowIdSchema }),
  z.strictObject({ kind: z.literal("task-output"), taskId: TaskIdSchema }),
    /* A gate's stored result payload, scoped by `(workflow, gate)` and NOT by a task id, because a gate owns no contract: its result schema is declared on the gate node itself. */
  z.strictObject({
    kind: z.literal("gate-result"),
    workflowId: WorkflowIdSchema,
    gateId: GateIdSchema,
  }),
    /* A commit contract's completion proof, scoped by the COMMIT task id, not by the verify task that may have read it: the proof schema is the commit contract's own declaration. */
  z.strictObject({ kind: z.literal("write-proof"), taskId: TaskIdSchema }),
]);
export type EvidenceValueScope = z.infer<typeof EvidenceValueScopeSchema>;

/** `ContractFieldPath`'s grammar, unbranded — the same paths provenance uses. */
export const EvidenceLeafPathSchema = z.string().regex(
  /^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)*$/,
  "evidence leaf path must be a dot-delimited camelCase object path",
);

export const EvidenceFieldClassificationSchema = z.strictObject({
  scope: EvidenceValueScopeSchema,
  path: EvidenceLeafPathSchema,
  classification: DataClassificationSchema,
  transform: EvidenceTransformSchema,
}).superRefine((entry, context) => {
  // Reject invalid sensitivity/transform pairings at declaration, before any run.
  if (!evidenceTransformAllowed(entry.classification, entry.transform)) {
    context.addIssue({
      code: "custom",
      path: ["transform"],
      message: `${entry.transform} is forbidden for ${entry.classification}`,
    });
  }
});
export type EvidenceFieldClassification = z.infer<typeof EvidenceFieldClassificationSchema>;

export const EVIDENCE_FIELD_CLASSIFICATIONS: readonly EvidenceFieldClassification[] = Object.freeze([
  ...workStudyRows,
  ...separationsReferenceRows,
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
].map((entry) => Object.freeze(EvidenceFieldClassificationSchema.parse(entry))));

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

export const EvidenceLeafSchema = z.strictObject({
  /** The dotted path, in the same vocabulary `FactProvenance.path` uses. */
  path: EvidenceLeafPathSchema,
  /** The leaf's own camelCase name, which is what `EvidenceFact.field` accepts. */
  field: z.string().regex(/^[a-z][A-Za-z0-9]*$/),
  /** Strictly JSON: a value that cannot serialize cannot be evidence. */
  value: JsonValueSchema,
});
export type EvidenceLeaf = z.infer<typeof EvidenceLeafSchema>;

/** Arrays and empty objects are leaves; sorted paths keep equivalent JSON receipts byte-stable. */
export function evidenceLeaves(value: unknown, prefix = ""): readonly EvidenceLeaf[] {
  if (Array.isArray(value) || value === null || typeof value !== "object") {
    return [leafOf(prefix, value)];
  }
  const entries = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  if (entries.length === 0) return [leafOf(prefix, value)];
  return entries.flatMap(([key, child]) => evidenceLeaves(
    child,
    prefix.length === 0 ? key : `${prefix}.${key}`,
  ));
}

function leafOf(path: string, value: unknown): EvidenceLeaf {
  if (path.length === 0) {
    throw new Error("an evidence leaf must be named; a bare scalar or array has no field identity");
  }
  const field = path.split(".").at(-1);
  if (field === undefined || !/^[a-z][A-Za-z0-9]*$/.test(field)) {
    throw new Error(`evidence leaf "${path}" has no camelCase field name`);
  }
  return Object.freeze(EvidenceLeafSchema.parse({ path, field, value }));
}

/** The declared classification, or a loud refusal naming the exact gap. */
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

/** Classified inputs use leaf names; redacted outputs use full paths. */
export function redactEvidenceLeaf(
  scope: EvidenceValueScope,
  leaf: EvidenceLeaf,
): z.infer<typeof RedactedFieldSchema> {
  const declared = classifyEvidenceLeaf(scope, leaf.path);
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

/** OCR answer paths that carry the canonical SSN on any registered form. */
const OCR_SSN_ANSWER_PATHS: ReadonlySet<string> = new Set(Object.values(OCR_FORMS).flatMap(({ fields }) =>
  fields.filter(({ canonicalFieldId }) => canonicalFieldId === "ssn").map(({ path }) => path)));

const OCR_SSN_MASK = "[SSN masked]";

/** An admitted OCR answer is one array member, below the leaf the `ssn` guard sees, so each is classified by its own field: an SSN answer's raw, canonical value and read text are masked in place, keeping every leaf address that observation origins name. */
function maskOcrSsnAnswers(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(maskOcrSsnAnswers);
  if (value === null || typeof value !== "object") return value;
  const answer = AdmittedAnswerSchema.safeParse(value);
  if (answer.success && OCR_SSN_ANSWER_PATHS.has(answer.data.path)) {
    if (answer.data.state === "read") return { ...answer.data, raw: OCR_SSN_MASK, value: OCR_SSN_MASK };
    if (answer.data.state === "unreadable") return { ...answer.data, raw: OCR_SSN_MASK, reason: OCR_SSN_MASK };
    return answer.data;
  }
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, maskOcrSsnAnswers(child)]));
}

/** An observed field as timeline, Context Data and Logs may hold it: no OCR SSN, including in rows retained before this rule. */
export function maskObservedOcrSsn(field: z.infer<typeof RedactedFieldSchema>): z.infer<typeof RedactedFieldSchema> {
  if (field.state !== "allowed") return field;
  return RedactedFieldSchema.parse({ ...field, value: maskOcrSsnAnswers(field.value) });
}

/** The observation copy of a leaf: OCR authority keeps the original answers; timeline, Context Data and Logs never receive an OCR SSN. */
export function redactObservedEvidenceLeaf(
  scope: EvidenceValueScope,
  leaf: EvidenceLeaf,
): z.infer<typeof RedactedFieldSchema> {
  return maskObservedOcrSsn(redactEvidenceLeaf(scope, leaf));
}

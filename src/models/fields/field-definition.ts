import { z } from "zod";
import { IntakeTargetFieldIdSchema, WorkflowIdSchema } from "../../rules/identity/ids.js";
import { DataClassificationSchema, EvidenceTransformSchema, evidenceTransformAllowed } from "../../rules/redaction/redaction.js";
import type { CellLocation } from "./cell-coercion.js";
import { normalizeHeader } from "./header.js";
import type { CanonicalField, CanonicalFieldEvidence } from "./registry.js";

export const CanonicalFieldIdSchema = z.enum([
  // Identity
  "eid",
  "ppsEid",
  "pid",
  "ssn",
  "dob",
  "fullName",
  "firstName",
  "lastName",
  "middleName",
  "middleInitial",
  "livedName",
  "suffix",
  // Contact
  "email",
  "workEmail",
  "personalEmail",
  "cellPhone",
  "homePhone",
  "workPhone",
  "address1",
  "address2",
  "city",
  "state",
  "postalCode",
  "country",
  "relationship",
  // Organization / employment
  "deptId",
  "department",
  "departmentCode",
  "jobTitle",
  "jobCode",
  "jobDescription",
  "positionNumber",
  "appointment",
  "recruitmentNumber",
  "workLocation",
  "supervisor",
  "viceChancellor",
  "viceChancellorCode",
  "employeeStatus",
  // Dates
  "effectiveDate",
  "hireDate",
  "separationDate",
  "lastDayWorked",
  "signatureDate",
  // Document / transaction
  "kualiDocId",
  "terminationType",
  "transactionNumber",
  "i9ProfileId",
  "transactionApprovalStatus",
]);
export type CanonicalFieldId = z.infer<typeof CanonicalFieldIdSchema>;

const FACTORY_DEFINED_FIELDS = new WeakSet<CanonicalField>();

/** Seal one canonical field, refusing a declaration that cannot hold; every check here is one a broken registry would otherwise pass silently. */
export function defineCanonicalField<S extends z.ZodType>(spec: {
  id: CanonicalFieldId;
  label: string;
  schema: S;
  coerce: (raw: string, location: CellLocation) => unknown;
  aliases: readonly string[];
  examples: readonly string[];
  classification: z.infer<typeof DataClassificationSchema>;
  redactTransform: z.infer<typeof EvidenceTransformSchema>;
  evidence: CanonicalFieldEvidence;
  auditNote?: string;
}): CanonicalField<S> {
  CanonicalFieldIdSchema.parse(spec.id);
  DataClassificationSchema.parse(spec.classification);
  EvidenceTransformSchema.parse(spec.redactTransform);
  if (spec.label.trim().length === 0) throw new Error(`canonical field ${spec.id} needs a label`);
  if (!evidenceTransformAllowed(spec.classification, spec.redactTransform)) {
    throw new Error(
      `canonical field ${spec.id} declares transform ${spec.redactTransform}, forbidden for ${spec.classification}`,
    );
  }
  if (spec.evidence === "audit-at-migration" && (spec.auditNote ?? "").trim().length === 0) {
    throw new Error(`canonical field ${spec.id} defers its shape and must say why in auditNote`);
  }
  if (spec.evidence === "resolved" && spec.auditNote !== undefined) {
    throw new Error(`canonical field ${spec.id} is resolved and must not carry an auditNote`);
  }
  if (spec.aliases.length === 0) throw new Error(`canonical field ${spec.id} needs at least one alias`);
  const normalizedAliases = spec.aliases.map((alias) => normalizeHeader(alias));
  if (new Set(normalizedAliases).size !== normalizedAliases.length) {
    throw new Error(`canonical field ${spec.id} repeats an alias`);
  }
  if (normalizedAliases.some((alias) => alias.length === 0)) {
    throw new Error(`canonical field ${spec.id} declares a blank alias`);
  }
  if (spec.examples.length === 0) throw new Error(`canonical field ${spec.id} needs at least one example`);
  const probeLocation: CellLocation = {
    // Parse probe locations so self-checks use the intake boundary's actual shape.
    workflow: WorkflowIdSchema.parse("registry-self-check"),
    // A FIXED instant: the self-check must not change answer with the calendar,
    // or a declared example could start failing on New Year's Day.
    readAt: "2026-01-01T00:00:00.000Z",
    sourceRow: 1,
    header: spec.label,
    targetFieldId: IntakeTargetFieldIdSchema.parse("selfCheck"),
  };
  for (const example of spec.examples) {
    const coerced = spec.coerce(example, probeLocation);
    const parsed = spec.schema.safeParse(coerced);
    if (!parsed.success) {
      throw new Error(
        `canonical field ${spec.id} example ${JSON.stringify(example)} does not survive its own coerce+parse`,
      );
    }
  }
  const field: CanonicalField<S> = {
    id: spec.id,
    label: spec.label,
    schema: spec.schema,
    coerce: spec.coerce,
    aliases: Object.freeze([...spec.aliases]),
    examples: Object.freeze([...spec.examples]),
    classification: spec.classification,
    redactTransform: spec.redactTransform,
    evidence: spec.evidence,
    ...(spec.auditNote === undefined ? {} : { auditNote: spec.auditNote }),
  };
  Object.freeze(field);
  FACTORY_DEFINED_FIELDS.add(field);
  return field;
}

export function isFactoryDefinedCanonicalField(candidate: CanonicalField): boolean {
  return FACTORY_DEFINED_FIELDS.has(candidate);
}

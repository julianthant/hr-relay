import { z } from "zod";
import { DateOnlySchema, EidSchema } from "../../rules/identity/ids.js";
import type { DataClassificationSchema, EvidenceTransformSchema } from "../../rules/redaction/redaction.js";
import { collapseWhitespace, normalizeEidDigits, type CellLocation } from "./cell-coercion.js";
import { auditedText, dateCoercer, nameCoercer, refuse, textCoercer, TextSchema } from "./field-coercers.js";
import { CanonicalFieldIdSchema, defineCanonicalField, type CanonicalFieldId } from "./field-definition.js";
import { SsnSchema } from "./header.js";
import { contactFields } from "./contact-fields.js";
import { LEGACY_LOOSE_WIDTH, organizationFields, positionFields } from "./position-fields.js";
import { employmentFields } from "./employment-fields.js";

export { CanonicalFieldIdSchema, defineCanonicalField, isFactoryDefinedCanonicalField, type CanonicalFieldId } from "./field-definition.js";

export const CanonicalFieldEvidenceSchema = z.enum(["resolved", "audit-at-migration"]);
export type CanonicalFieldEvidence = z.infer<typeof CanonicalFieldEvidenceSchema>;

export interface CanonicalField<S extends z.ZodType = z.ZodType> {
  readonly id: CanonicalFieldId;
  readonly label: string;
  readonly schema: S;
  readonly coerce: (raw: string, location: CellLocation) => unknown;
  readonly aliases: readonly string[];
  readonly examples: readonly string[];
  readonly classification: z.infer<typeof DataClassificationSchema>;
  readonly redactTransform: z.infer<typeof EvidenceTransformSchema>;
  readonly evidence: CanonicalFieldEvidence;
  readonly auditNote?: string;
}

export const PostalCodeSchema = contactFields.postalCode.schema;
export const UsStateCodeSchema = contactFields.state.schema;
export const PhoneDigitsSchema = contactFields.cellPhone.schema;
export const EmailSchema = contactFields.email.schema;
export const MiddleInitialSchema = z.string().regex(/^[A-Za-z]$/, "middle initial must be one letter");
export const PpsEidSchema = z.string().regex(/^\d+$/, "PPS EID must be digits").brand<"PpsEid">();

export const CANONICAL_FIELDS = Object.freeze({
  eid: defineCanonicalField({
    id: "eid", label: "Employee ID (EID)",
    schema: EidSchema,
    coerce: (raw, location) => {
      const digits = normalizeEidDigits(raw);
      if (digits.length === 0) refuse(location, "eid", raw, "contains no digits");
      if (!/^10\d{6}$/.test(digits)) {
        refuse(location, "eid", raw, "is not a UCPath EID (must be 10xxxxxx, 8 digits)");
      }
      return digits;
    },
    aliases: ["UCPath ID", "Employee ID", "Empl ID", "Employee ID#", "EID", "UCPath Employee ID", "Empl ID#"],
    examples: ["10873698", "10456712"],
    classification: "direct-identifier",
    redactTransform: "last4",
    evidence: "resolved",
  }),
  ppsEid: defineCanonicalField({
    id: "ppsEid", label: "PPS ID",
    schema: PpsEidSchema,
    coerce: (raw, location) => {
      const digits = collapseWhitespace(raw);
      if (!/^\d+$/.test(digits)) refuse(location, "ppsEid", raw, "is not a numeric PPS ID");
      return digits;
    },
    aliases: ["PPS ID", "PPS EID", "PPS Employee ID"],
    examples: ["00123456", "123456"],
    classification: "direct-identifier", redactTransform: "last4", evidence: "resolved",
  }),
  pid: auditedText({
    id: "pid", label: "UCSD PID",
    aliases: ["PID", "UCSD PID", "Student PID"],
    examples: ["A00000000"],
    classification: "direct-identifier",
    redactTransform: "digest",
    auditNote: LEGACY_LOOSE_WIDTH,
  }),
  ssn: defineCanonicalField({
    id: "ssn", label: "Social Security Number",
    schema: SsnSchema,
    coerce: (raw, location) => {
      const digits = raw.replace(/\D+/g, "");
      if (digits.length !== 9) refuse(location, "ssn", raw, "is not a nine-digit SSN");
      return digits;
    },
    aliases: ["SSN", "Social Security Number", "National ID", "NID"],
    examples: ["123456789"],
    classification: "direct-identifier",
    redactTransform: "digest",
    evidence: "resolved",
  }),
  dob: defineCanonicalField({
    id: "dob", label: "Date of Birth",
    schema: DateOnlySchema,
    coerce: dateCoercer("dob"),
    aliases: ["DOB", "Date of Birth", "Birth Date", "Birthdate"],
    examples: ["01/14/1998", "1998-01-14"],
    classification: "direct-identifier", redactTransform: "digest", evidence: "resolved",
  }),
  fullName: defineCanonicalField({
    id: "fullName", label: "Full Name",
    schema: TextSchema,
    coerce: nameCoercer("fullName"),
    aliases: [
      "Name", "Legal Name", "Employee Name", "Employee Name Current", "Student Name",
      "Full Name", "Printed Name", "Contact Name",
    ],
    examples: ["Sampleworker, Casefixture", "Casefixture Sampleworker"],
    classification: "direct-identifier", redactTransform: "digest", evidence: "resolved",
  }),
  firstName: defineCanonicalField({
    id: "firstName", label: "First Name",
    schema: TextSchema,
    coerce: nameCoercer("firstName"),
    aliases: ["First Name", "First", "Given Name"],
    examples: ["Casefixture"],
    classification: "direct-identifier", redactTransform: "digest", evidence: "resolved",
  }),
  lastName: defineCanonicalField({
    id: "lastName", label: "Last Name",
    schema: TextSchema,
    coerce: nameCoercer("lastName"),
    aliases: ["Last Name", "Last", "Surname", "Family Name"],
    examples: ["Sampleworker"],
    classification: "direct-identifier", redactTransform: "digest", evidence: "resolved",
  }),
  middleName: defineCanonicalField({
    id: "middleName", label: "Middle Name",
    schema: TextSchema,
    coerce: nameCoercer("middleName"),
    aliases: ["Middle Name", "Middle"],
    examples: ["Rae"],
    classification: "direct-identifier", redactTransform: "digest", evidence: "resolved",
  }),
  middleInitial: defineCanonicalField({
    id: "middleInitial", label: "Middle Initial",
    schema: MiddleInitialSchema,
    coerce: (raw, location) => {
      const value = collapseWhitespace(raw).replace(/\.$/, "");
      if (!/^[A-Za-z]$/.test(value)) refuse(location, "middleInitial", raw, "is not a single letter");
      return value.toUpperCase();
    },
    aliases: ["Middle Initial", "MI"],
    examples: ["R", "R."],
    classification: "direct-identifier", redactTransform: "digest", evidence: "resolved",
  }),
  livedName: defineCanonicalField({
    id: "livedName", label: "Lived Name",
    schema: TextSchema,
    coerce: nameCoercer("livedName"),
    aliases: ["Lived Name", "Preferred Name", "Chosen Name"],
    examples: ["Casefixture"],
    classification: "direct-identifier", redactTransform: "digest", evidence: "resolved",
  }),
  suffix: defineCanonicalField({
    id: "suffix", label: "Name Suffix",
    schema: TextSchema,
    coerce: textCoercer("suffix"),
    aliases: ["Suffix", "Name Suffix"],
    examples: ["Jr", "III"],
    classification: "direct-identifier", redactTransform: "digest", evidence: "resolved",
  }),
  ...contactFields,
  ...positionFields,
  supervisor: defineCanonicalField({
    id: "supervisor", label: "Supervisor",
    schema: TextSchema,
    coerce: nameCoercer("supervisor"),
    aliases: ["Supervisor", "Manager", "Reports To"],
    examples: ["Sampleworker, Casefixture"],
    classification: "direct-identifier", redactTransform: "digest", evidence: "resolved",
  }),
  ...organizationFields,
  ...employmentFields,
} satisfies Record<CanonicalFieldId, CanonicalField>);

export const CANONICAL_FIELD_IDS: readonly CanonicalFieldId[] = Object.freeze(
  CanonicalFieldIdSchema.options,
);

export function canonicalField(id: CanonicalFieldId): CanonicalField {
  return CANONICAL_FIELDS[id];
}

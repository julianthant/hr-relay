import { z } from "zod";
import type { DataClassificationSchema, EvidenceTransformSchema } from "../../rules/redaction/redaction.js";
import {
  CellCoercionError,
  collapseWhitespace,
  displayPersonName,
  normalizePhoneDigits,
  parseUsOrIsoDate,
  type CellLocation,
} from "./cell-coercion.js";
import { defineCanonicalField, type CanonicalFieldId } from "./field-definition.js";

export function refuse(location: CellLocation, id: CanonicalFieldId, raw: string, reason: string): never {
  throw new CellCoercionError({ location, canonicalFieldId: id, raw, reason });
}

/** A conservative trimmed-text schema for fields whose real width is unaudited. */
export const TextSchema = z.string().min(1);

export function textCoercer(id: CanonicalFieldId) {
  return (raw: string, location: CellLocation): unknown => {
    const value = collapseWhitespace(raw);
    if (value.length === 0) refuse(location, id, raw, "is blank");
    return value;
  };
}

export function nameCoercer(id: CanonicalFieldId) {
  return (raw: string, location: CellLocation): unknown => {
    const value = displayPersonName(raw);
    if (value.length === 0) refuse(location, id, raw, "is not a person name");
    return value;
  };
}

export function dateCoercer(id: CanonicalFieldId) {
  return (raw: string, location: CellLocation): unknown => {
    // The observation instant resolves a two-digit year, so a replayed read
    // resolves its dates exactly as the original read did.
    const value = parseUsOrIsoDate(raw, location.readAt);
    if (value === null) {
      refuse(location, id, raw, "is not a calendar date (expected M/D/YY, M-D-YY, MM/DD/YYYY or YYYY-MM-DD)");
    }
    return value;
  };
}

export function phoneCoercer(id: CanonicalFieldId) {
  return (raw: string, location: CellLocation): unknown => {
    const digits = normalizePhoneDigits(raw);
    if (digits.length === 0) refuse(location, id, raw, "contains no digits");
    return digits;
  };
}

export function emailCoercer(id: CanonicalFieldId) {
  return (raw: string, location: CellLocation): unknown => {
    const value = collapseWhitespace(raw).toLowerCase();
    if (value.length === 0) refuse(location, id, raw, "is blank");
    return value;
  };
}

/** A text field whose real width is not yet evidenced, kept together so the deferral is visible as one decision rather than scattered as a habit. */
export function auditedText(spec: {
  id: CanonicalFieldId;
  label: string;
  aliases: readonly string[];
  examples: readonly string[];
  classification: z.infer<typeof DataClassificationSchema>;
  redactTransform: z.infer<typeof EvidenceTransformSchema>;
  auditNote: string;
}) {
  return defineCanonicalField({
    ...spec,
    schema: TextSchema,
    coerce: textCoercer(spec.id),
    evidence: "audit-at-migration",
  });
}

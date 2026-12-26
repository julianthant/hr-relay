import { z } from "zod";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import {
  FingerprintSchema,
  IntakeTargetFieldIdSchema,
  IsoInstantSchema,
  SourceColumnIdSchema,
  WorkflowIdSchema,
  type SourceColumnId,
} from "../../rules/identity/ids.js";
import { CanonicalFieldIdSchema } from "../fields/registry.js";
import { normalizeHeader } from "../fields/header.js";

export const DetectedColumnSchema = z.strictObject({
  sourceColumnId: SourceColumnIdSchema,
  header: z.string(),
  normalizedHeader: z.string(),
  occurrence: z.number().int().positive(),
  currentIndex: z.number().int().nonnegative(),
  samples: z.array(z.string()),
});
export type DetectedColumn = z.infer<typeof DetectedColumnSchema>;

export const ColumnBindingSchema = z.strictObject({
  targetFieldId: IntakeTargetFieldIdSchema,
  canonicalFieldId: CanonicalFieldIdSchema,
  sourceColumnId: SourceColumnIdSchema,
  confirmedAt: IsoInstantSchema,
});
export type ColumnBinding = z.infer<typeof ColumnBindingSchema>;

export const ColumnMappingSchema = z.strictObject({
  workflow: WorkflowIdSchema,
  intakeProjectionFingerprint: FingerprintSchema,
  fingerprint: FingerprintSchema,
  savedAt: IsoInstantSchema,
  headerRowIndex: z.number().int().nonnegative(),
  columns: z.array(DetectedColumnSchema.omit({ samples: true })),
  bindings: z.array(ColumnBindingSchema),
});

export function sourceColumnId(header: string, occurrence: number): SourceColumnId {
  if (!Number.isInteger(occurrence) || occurrence < 1) {
    throw new Error(`source column occurrence must be a positive integer, got ${String(occurrence)}`);
  }
  const canonical = canonicalJsonStringify({ normalizedHeader: normalizeHeader(header), occurrence });
  const base64 = btoa(String.fromCharCode(...new TextEncoder().encode(canonical)));
  return SourceColumnIdSchema.parse(base64.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", ""));
}

export function detectColumns(
  headers: readonly string[],
  samplesByIndex: readonly (readonly string[])[] = [],
): DetectedColumn[] {
  const occurrences = new Map<string, number>();
  return headers.map((header, index) => {
    const normalized = normalizeHeader(header);
    const occurrence = (occurrences.get(normalized) ?? 0) + 1;
    occurrences.set(normalized, occurrence);
    return DetectedColumnSchema.parse({
      sourceColumnId: sourceColumnId(header, occurrence),
      header,
      normalizedHeader: normalized,
      occurrence,
      currentIndex: index,
      samples: [...(samplesByIndex[index] ?? [])],
    });
  });
}

export { headerFingerprint } from "./mapping-snapshot.js";

import { headerFingerprint } from "./mapping-snapshot.js";
import { resolveBindings } from "./binding-resolution.js";
import { z } from "zod";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import {
  FingerprintSchema,
  IntakeTargetFieldIdSchema,
  IsoInstantSchema,
  SourceColumnIdSchema,
  WorkflowIdSchema,
  type IntakeTargetFieldId,
  type SourceColumnId,
} from "../../rules/identity/ids.js";
import { CanonicalFieldIdSchema } from "../fields/registry.js";
import { normalizeHeader } from "../fields/header.js";
import type { IntakeProjection } from "./projection.js";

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
export type ColumnMapping = z.infer<typeof ColumnMappingSchema>;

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

export { headerFingerprint, deriveMappingSnapshotHash } from "./mapping-snapshot.js";

export const BindingResolutionSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("held"),
    targetFieldId: IntakeTargetFieldIdSchema,
    sourceColumnId: SourceColumnIdSchema,
    header: z.string(),
  }),
  z.strictObject({
    state: z.literal("confirmation-required"),
    targetFieldId: IntakeTargetFieldIdSchema,
    sourceColumnId: SourceColumnIdSchema,
    header: z.string(),
    reason: z.enum(["duplicate-header", "column-moved"]),
    movedFrom: z.number().int().nonnegative().optional(),
    movedTo: z.number().int().nonnegative().optional(),
  }),
  z.strictObject({
    state: z.literal("unbound"),
    targetFieldId: IntakeTargetFieldIdSchema,
    reason: z.enum(["column-absent", "target-absent", "canonical-changed"]),
    savedHeader: z.string(),
    message: z.string().min(1),
  }),
]);
export type BindingResolution = z.infer<typeof BindingResolutionSchema>;

export const MappingReuseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("refused"),
    reason: z.enum(["workflow-mismatch", "projection-changed", "layout-mismatch"]),
    message: z.string().min(1),
  }),
  z.strictObject({
    outcome: z.literal("offered"),
    resolutions: z.array(BindingResolutionSchema),
    unboundRequired: z.array(IntakeTargetFieldIdSchema),
    readyToRun: z.boolean(),
  }),
]);
export type MappingReuse = z.infer<typeof MappingReuseSchema>;

export function resolveSavedMapping(args: {
  mapping: ColumnMapping;
  detected: readonly DetectedColumn[];
  projection: IntakeProjection;
  workflow: string;
}): MappingReuse {
  const { mapping, detected, projection } = args;

  if (mapping.workflow !== args.workflow) {
    return MappingReuseSchema.parse({
      outcome: "refused",
      reason: "workflow-mismatch",
      message: `saved mapping targets ${mapping.workflow}, not ${args.workflow}`,
    });
  }
  if (mapping.intakeProjectionFingerprint !== projection.fingerprint) {
    return MappingReuseSchema.parse({
      outcome: "refused",
      reason: "projection-changed",
      message:
        `saved mapping was built against intake projection ${mapping.intakeProjectionFingerprint.slice(0, 12)}, `
        + `which has since changed to ${projection.fingerprint.slice(0, 12)} — re-map`,
    });
  }
  if (headerFingerprint(detected) !== mapping.fingerprint) {
    return MappingReuseSchema.parse({
      outcome: "refused",
      reason: "layout-mismatch",
      message: "this file's columns are not the layout the saved mapping was built for — re-map",
    });
  }

  const resolutions = resolveBindings(mapping, detected, projection, value => BindingResolutionSchema.parse(value));
  const resolvedTargets = new Set(
    resolutions.filter((entry) => entry.state !== "unbound").map((entry) => entry.targetFieldId),
  );
  const unboundRequired = projection.targets
    .filter((target) => target.required && !resolvedTargets.has(target.targetFieldId))
    .map((target) => target.targetFieldId);

  return MappingReuseSchema.parse({
    outcome: "offered",
    resolutions,
    unboundRequired,
    readyToRun: unboundRequired.length === 0
      && resolutions.every((entry) => entry.state === "held"),
  });
}

export function confirmBinding(args: {
  projection: IntakeProjection;
  detected: readonly DetectedColumn[];
  targetFieldId: IntakeTargetFieldId;
  sourceColumnId: SourceColumnId;
  confirmedAt: string;
}): ColumnBinding {
  const target = args.projection.target(args.targetFieldId);
  if (target === undefined) {
    throw new Error(`cannot bind ${args.targetFieldId}: this workflow's intake projection does not declare it`);
  }
  const column = args.detected.find((entry) => entry.sourceColumnId === args.sourceColumnId);
  if (column === undefined) {
    throw new Error(`cannot bind ${args.targetFieldId}: the chosen column is not present in this file`);
  }
  return ColumnBindingSchema.parse({
    targetFieldId: target.targetFieldId,
    canonicalFieldId: target.canonicalFieldId,
    sourceColumnId: column.sourceColumnId,
    confirmedAt: IsoInstantSchema.parse(args.confirmedAt),
  });
}

export function heldBindings(reuse: MappingReuse): readonly IntakeTargetFieldId[] {
  if (reuse.outcome === "refused") return [];
  return reuse.resolutions
    .filter((entry) => entry.state === "held")
    .map((entry) => entry.targetFieldId)
    .sort((left, right) => left.localeCompare(right));
}

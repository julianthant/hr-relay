import { z } from "zod";
import { JsonValueSchema } from "../../rules/validation/canonical-json.js";
import { intakeManifestRowIssues } from "../../rules/intake/manifest-row-issues.js";
import { BoundaryIssueSchema } from "../failures/boundary-failure.js";
import {
  ArtifactIdSchema, FingerprintSchema, IntakeManifestIdSchema, IntakeTargetFieldIdSchema,
  IsoInstantSchema, ItemIdSchema, RowRejectIdSchema, SourceColumnIdSchema, WorkflowIdSchema,
} from "../../rules/identity/ids.js";
import { RedactedValueSchema } from "../../rules/redaction/redaction.js";

import { ValidRowSchema } from "./manifest-rerun.js";
export { ValidRowSchema, RerunDiffSchema, EnqueueReadinessSchema, type RerunDiff, type EnqueueReadiness } from "./manifest-rerun.js";

export const IntakeErrorCodeSchema = z.enum([
  "unmapped-required",
  "cell-coercion",
  "field-schema",
  "workflow-schema",
  "duplicate-identity",
  "cross-field",
]);
export type IntakeErrorCode = z.infer<typeof IntakeErrorCodeSchema>;

const SourceColumnRefSchema = z.strictObject({
  sourceColumnId: SourceColumnIdSchema,
  header: z.string(),
});

const RejectLocation = {
  rejectId: RowRejectIdSchema,
  sourceRow: z.number().int().positive(),
  code: IntakeErrorCodeSchema,
  reason: z.string().min(1),
} as const;

export const RowRejectSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...RejectLocation,
    kind: z.literal("unmapped-required"),
    field: IntakeTargetFieldIdSchema,
  }),
  z.strictObject({
    ...RejectLocation,
    kind: z.literal("cell-coercion"),
    field: IntakeTargetFieldIdSchema,
    column: SourceColumnRefSchema,
    raw: RedactedValueSchema,
  }),
  z.strictObject({
    ...RejectLocation,
    kind: z.literal("field-schema"),
    field: IntakeTargetFieldIdSchema,
    column: SourceColumnRefSchema,
    raw: RedactedValueSchema,
    issues: z.array(BoundaryIssueSchema).min(1),
  }),
  z.strictObject({
    ...RejectLocation,
    kind: z.literal("workflow-schema"),
    path: z.array(z.union([z.string(), z.number().int().nonnegative()])),
    issues: z.array(BoundaryIssueSchema).min(1),
  }),
  z.strictObject({
    ...RejectLocation,
    kind: z.literal("duplicate-identity"),
    itemId: ItemIdSchema,
    collidingSourceRows: z.array(z.number().int().positive()).min(2),
  }),
  z.strictObject({
    ...RejectLocation,
    kind: z.literal("cross-field"),
    paths: z.array(IntakeTargetFieldIdSchema).min(2),
    issues: z.array(BoundaryIssueSchema).min(1),
  }),
]);
export type RowReject = z.infer<typeof RowRejectSchema>;

export const SourceRowDispositionSchema = z.strictObject({
  sourceRow: z.number().int().positive(),
  disposition: z.enum(["valid", "rejected", "excluded"]),
  itemId: ItemIdSchema.optional(),
  currentRejectIds: z.array(RowRejectIdSchema),
});

export const IntakeCorrectionSchema = z.strictObject({
  sourceRow: z.number().int().positive(),
  field: IntakeTargetFieldIdSchema,
  original: RedactedValueSchema,
  correctedValue: JsonValueSchema,
  correctedAt: IsoInstantSchema,
});

export const IntakeExclusionSchema = z.strictObject({
  sourceRow: z.number().int().positive(),
  reason: z.string().min(1),
  operatorConfirmedAt: IsoInstantSchema,
});

export const IntakeManifestTotalsSchema = z.strictObject({
  sourceRows: z.number().int().nonnegative(),
  valid: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  rejectionEvents: z.number().int().nonnegative(),
  excluded: z.number().int().nonnegative(),
  corrected: z.number().int().nonnegative(),
});
export type IntakeManifestTotals = z.infer<typeof IntakeManifestTotalsSchema>;

const IntakeManifestTerminalFields = {
  manifestId: IntakeManifestIdSchema,
  mappingFingerprint: FingerprintSchema,
  mappingSnapshotHash: FingerprintSchema,
  intakeProjectionFingerprint: FingerprintSchema,
  workflowContractFingerprint: FingerprintSchema,
  canonicalInputSchemaHash: FingerprintSchema,
  createdAt: IsoInstantSchema,
  totals: IntakeManifestTotalsSchema,
  sourceRowDispositions: z.array(SourceRowDispositionSchema),
  validRows: z.array(ValidRowSchema),
} as const;

export const IntakeManifestTerminalProjectionSchema = z.strictObject(IntakeManifestTerminalFields)
  .superRefine((manifest, context) => {
    for (const rowIssue of intakeManifestRowIssues(manifest)) {
      context.addIssue({ code: "custom", message: rowIssue.message, path: [...rowIssue.path] });
    }
  });

export const IntakePlanManifestSchema = z.strictObject({
  version: z.literal(1),
  workflow: WorkflowIdSchema,
  source: z.strictObject({
    artifactId: ArtifactIdSchema,
    sha256: FingerprintSchema,
    originalName: z.string().min(1),
  }),
  ...IntakeManifestTerminalFields,
  rejectedRows: z.array(RowRejectSchema),
  corrections: z.array(IntakeCorrectionSchema),
  exclusions: z.array(IntakeExclusionSchema),
}).superRefine((manifest, context) => {
  const issue = (message: string, path: (string | number)[] = []): void => {
    context.addIssue({ code: "custom", message, path });
  };

  const rows = manifest.sourceRowDispositions;
  for (const rowIssue of intakeManifestRowIssues(manifest)) {
    issue(rowIssue.message, [...rowIssue.path]);
  }
  if (manifest.totals.rejectionEvents !== manifest.rejectedRows.length) {
    issue("totals.rejectionEvents disagrees with the recorded rejection history", ["totals", "rejectionEvents"]);
  }
  if (manifest.totals.corrected !== manifest.corrections.length) {
    issue("totals.corrected disagrees with the recorded corrections", ["totals", "corrected"]);
  }

  const sourceRowByRejectId = new Map(manifest.rejectedRows.map((reject) => [reject.rejectId, reject.sourceRow]));
  if (sourceRowByRejectId.size !== manifest.rejectedRows.length) issue("rejectedRows repeats a rejection id");
  for (const row of rows) {
    for (const rejectId of row.currentRejectIds) {
      const rejectionSourceRow = sourceRowByRejectId.get(rejectId);
      if (rejectionSourceRow === undefined) {
        issue(`source row ${String(row.sourceRow)} cites rejection ${rejectId}, which is not in the history`);
      } else if (rejectionSourceRow !== row.sourceRow) {
        issue(`source row ${String(row.sourceRow)} cites rejection ${rejectId}, which belongs to source row ${String(rejectionSourceRow)}`);
      }
    }
  }
}).superRefine((manifest, context) => {
  const rows = manifest.sourceRowDispositions;
  const issue = (message: string): void => {
    context.addIssue({ code: "custom", message, path: [] });
  };

  const excludedRows = new Set(manifest.exclusions.map((exclusion) => exclusion.sourceRow));
  if (excludedRows.size !== manifest.exclusions.length) issue("exclusions repeats a source row");
  for (const row of rows) {
    if (row.disposition === "excluded" && !excludedRows.has(row.sourceRow)) {
      issue(`source row ${String(row.sourceRow)} is excluded with no recorded operator confirmation`);
    }
  }
  for (const exclusion of manifest.exclusions) {
    if (rows.find((row) => row.sourceRow === exclusion.sourceRow)?.disposition !== "excluded") {
      issue(`exclusions carries source row ${String(exclusion.sourceRow)}, which is not currently excluded`);
    }
  }
  for (const correction of manifest.corrections) {
    if (!rows.some((row) => row.sourceRow === correction.sourceRow)) {
      issue(`correction names source row ${String(correction.sourceRow)}, which the file does not have`);
    }
  }
});
export type IntakePlanManifest = z.infer<typeof IntakePlanManifestSchema>;
